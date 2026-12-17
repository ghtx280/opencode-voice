/**
 * opencode-voice — диктація в OpenCode Desktop через вбудований мікрофон біля Send.
 *
 * Новий OpenCode (2.6.x) показує рідну іконку мікрофона в панелі композера лише тоді,
 * коли існує ~/.local/share/hex/local-api.json — файл із портом і токеном локального
 * сервера, який розмовляє протоколом Hex.
 *
 * Цей серверний плагін сам піднімає такий локальний сервер:
 *   - пише ~/.local/share/hex/local-api.json (і прибирає його при виході/вивантаженні);
 *   - POST /dictations починає запис через pw-record (PipeWire) у WAV 16 kHz mono;
 *   - finish зупиняє запис, вирізає паузи/тишу (RMS-детекція, як у старому плагіні),
 *     відправляє WAV у Groq (whisper-large-v3) і повертає транскрипт;
 *   - cancel зупиняє запис і видаляє файл.
 *
 * UI (іконка, вставка тексту в позицію курсора, спінер, помилки) малює сам OpenCode.
 * Без Hex, без локальних моделей.
 */
import { Plugin } from "@opencode/plugin"
import { createServer } from "http"
import { spawn } from "child_process"
import { mkdirSync, writeFileSync, readFileSync, renameSync, unlinkSync } from "fs"
import { join } from "path"
import { homedir, tmpdir } from "os"
import { randomBytes } from "crypto"

const GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions"
const MODEL = "whisper-large-v3"
const SYMBOL = Symbol.for("opencode-voice.hex-daemon.v2")

function log(...args) {
  console.log("[opencode-voice]", ...args)
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    if (typeof t.unref === "function") t.unref()
  })
}

function supportDir() {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(base, "hex")
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(data),
    Connection: "close",
  })
  res.end(data)
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve) => {
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > limit) req.destroy()
    })
    req.on("end", resolve)
    req.on("error", resolve)
  })
}

/* ------------------------------------------------------------------ */
/* WAV: вирізання пауз/вдихів (порт логіки старого gui-experimental.js) */
/* ------------------------------------------------------------------ */

function parseWav(wav) {
  if (!wav || wav.length < 46) return null
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") return null
  let off = 12
  let fmt = null
  let dataOff = -1
  let dataLen = 0
  while (off + 8 <= wav.length) {
    const id = wav.toString("ascii", off, off + 4)
    const size = wav.readUInt32LE(off + 4)
    const body = off + 8
    if (id === "fmt ") {
      fmt = {
        format: wav.readUInt16LE(body),
        channels: wav.readUInt16LE(body + 2),
        rate: wav.readUInt32LE(body + 4),
        bits: wav.readUInt16LE(body + 14),
      }
    } else if (id === "data") {
      dataOff = body
      dataLen = Math.min(size || wav.length - body, wav.length - body)
      break
    }
    off = body + size + (size & 1)
  }
  if (!fmt || dataOff < 0 || dataLen < 2) return null
  if (fmt.format !== 1 || fmt.bits !== 16 || fmt.channels !== 1) return null
  return { fmt, dataOff, dataLen, rate: fmt.rate || 16000 }
}

function encodeWav(samples, rate) {
  const bytes = samples.length * 2
  const out = Buffer.alloc(44 + bytes)
  out.write("RIFF", 0, "ascii")
  out.writeUInt32LE(36 + bytes, 4)
  out.write("WAVE", 8, "ascii")
  out.write("fmt ", 12, "ascii")
  out.writeUInt32LE(16, 16)
  out.writeUInt16LE(1, 20)
  out.writeUInt16LE(1, 22)
  out.writeUInt32LE(rate, 24)
  out.writeUInt32LE(rate * 2, 28)
  out.writeUInt16LE(2, 32)
  out.writeUInt16LE(16, 34)
  out.write("data", 36, "ascii")
  out.writeUInt32LE(bytes, 40)
  let o = 44
  for (let i = 0; i < samples.length; i++, o += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), o)
  }
  return out
}

/**
 * Повертає WAV лише з мовленням або null, якщо мовлення не знайдено.
 */
function trimSilence(wav) {
  const parsed = parseWav(wav)
  if (!parsed) return null
  const { dataOff, dataLen, rate } = parsed
  const nSamples = Math.floor(dataLen / 2)
  if (nSamples < 1) return null
  const data = new Float32Array(nSamples)
  for (let i = 0; i < nSamples; i++) data[i] = wav.readInt16LE(dataOff + i * 2) / 32768

  const frame = Math.max(1, Math.round(rate * 0.02)) // 20 мс
  const n = Math.floor(data.length / frame)
  if (n < 3) return null

  const rms = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let sum = 0
    const off = i * frame
    for (let j = 0; j < frame; j++) {
      const v = data[off + j]
      sum += v * v
    }
    rms[i] = Math.sqrt(sum / frame)
  }

  const sorted = Float32Array.from(rms).sort()
  const floor = sorted[Math.floor(n * 0.1)] ?? 0
  const threshold = Math.max(0.0035, floor * 4, 1e-4)

  const PAD = 6 // 120 мс запасу навколо мовлення
  const GAP = 18 // паузи до ~360 мс вважаємо частиною мовлення

  const speech = new Array(n)
  for (let i = 0; i < n; i++) speech[i] = rms[i] > threshold

  const segs = []
  let start = -1
  let gap = 0
  for (let i = 0; i < n; i++) {
    if (speech[i]) {
      if (start === -1) start = i
      gap = 0
    } else if (start !== -1) {
      if (++gap > GAP) {
        segs.push([start, i - gap])
        start = -1
        gap = 0
      }
    }
  }
  if (start !== -1) segs.push([start, n - 1])

  const kept = segs.filter(([a, b]) => b - a + 1 >= 5)
  if (kept.length === 0) return null

  const fade = Math.min(Math.round(rate * 0.01), Math.round((frame * PAD) / 2))
  const pieces = []
  for (const [a, b] of kept) {
    const from = Math.max(0, (a - PAD) * frame)
    const to = Math.min(data.length, (b + 1 + PAD) * frame)
    const len = to - from
    if (len <= 0) continue
    const chunk = new Float32Array(len)
    chunk.set(data.subarray(from, to))
    for (let i = 0; i < fade && i < len; i++) {
      const k = i / fade
      chunk[i] *= k
      chunk[len - 1 - i] *= k
    }
    pieces.push(chunk)
  }
  if (pieces.length === 0) return null

  const total = pieces.reduce((s, c) => s + c.length, 0)
  const out = new Float32Array(total)
  let o = 0
  for (const c of pieces) {
    out.set(c, o)
    o += c.length
  }
  return encodeWav(out, rate)
}

/* ------------------------------------------------------------------ */
/* Запис із мікрофона                                                  */
/* ------------------------------------------------------------------ */

function startCapture(d, res) {
  const id = d.nextId++
  const owner = randomBytes(16).toString("hex")
  const file = join(tmpdir(), `opencode-voice-${process.pid}-${id}-${Date.now()}.wav`)
  let proc
  try {
    proc = spawn("pw-record", ["--format", "s16", "--rate", "16000", "--channels", "1", file], {
      stdio: ["ignore", "ignore", "pipe"],
    })
  } catch (err) {
    log("spawn pw-record failed:", err?.message || err)
    return sendJson(res, 503, { code: "service-capture-unavailable" })
  }
  const cap = { id, owner, file, proc, stderr: "", exited: false }
  cap.exitPromise = new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      cap.exited = true
      resolve()
    }
    proc.once("exit", finish)
    proc.once("error", (err) => {
      cap.stderr += String(err?.message || err)
      finish()
    })
  })
  if (proc.stderr) {
    proc.stderr.on("data", (buf) => {
      if (cap.stderr.length < 4000) cap.stderr += buf.toString()
    })
  }
  d.active = cap
  log(`capture #${id} started (pid ${proc.pid ?? "?"})`)
  sendJson(res, 200, { id, ownerToken: owner })
}

async function stopRecorder(cap, graceMs = 1500) {
  if (cap.exited) return
  try {
    cap.proc.kill("SIGINT")
  } catch {}
  const done = await Promise.race([cap.exitPromise.then(() => true), sleep(graceMs).then(() => false)])
  if (!done && !cap.exited) {
    try {
      cap.proc.kill("SIGKILL")
    } catch {}
    await Promise.race([cap.exitPromise, sleep(500)])
  }
}

async function discardCapture(cap) {
  await stopRecorder(cap)
  try {
    unlinkSync(cap.file)
  } catch {}
}

async function transcribe(apiKey, wav) {
  const form = new FormData()
  form.append("file", new Blob([wav], { type: "audio/wav" }), "speech.wav")
  form.append("model", MODEL)
  form.append("response_format", "json")
  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(120000),
  })
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 300)
    throw new Error(`Groq ${res.status}: ${text}`)
  }
  const data = await res.json()
  return (data.text || "").trim()
}

async function finishCapture(d, cap) {
  await stopRecorder(cap)
  let wav = null
  try {
    wav = readFileSync(cap.file)
  } catch {}
  try {
    unlinkSync(cap.file)
  } catch {}
  if (!wav || wav.length < 46) return ""
  const trimmed = trimSilence(wav)
  if (!trimmed) return ""
  return await transcribe(d.apiKey, trimmed)
}

/* ------------------------------------------------------------------ */
/* Локальний HTTP-сервер (протокол Hex local API)                      */
/* ------------------------------------------------------------------ */

async function handleRequest(d, req, res) {
  const method = req.method || "GET"
  const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname
  if (req.headers["authorization"] !== `Bearer ${d.token}`) {
    return sendJson(res, 401, { code: "unauthorized" })
  }
  if (method === "GET" && pathname === "/capabilities") {
    return sendJson(res, 200, { serviceCapture: true, dictationPartials: false })
  }
  if (method === "POST" && pathname === "/dictations") {
    await readBody(req)
    if (d.active) return sendJson(res, 409, { code: "dictation-busy" })
    return startCapture(d, res)
  }
  const m = pathname.match(/^\/dictations\/(\d+)\/(heartbeat|partials|finish|cancel)$/)
  if (!m) return sendJson(res, 404, { code: "not_found" })
  const id = Number(m[1])
  const action = m[2]
  if (action === "partials") return sendJson(res, 404, { code: "not_found" })
  await readBody(req)

  const cap = d.active
  const owner = req.headers["x-hex-dictation-token"]
  if (!cap || cap.id !== id || cap.owner !== owner) {
    return sendJson(res, 404, { code: "dictation-not-found" })
  }
  if (action === "heartbeat") {
    res.writeHead(204, { Connection: "close" })
    res.end()
    return
  }
  if (action === "cancel") {
    d.active = null
    await discardCapture(cap)
    log(`capture #${id} cancelled`)
    res.writeHead(204, { Connection: "close" })
    res.end()
    return
  }
  // finish
  d.active = null
  try {
    const transcript = await finishCapture(d, cap)
    log(`capture #${id} finished: ${transcript.length} chars`)
    sendJson(res, 200, { transcript })
  } catch (err) {
    log(`capture #${id} failed:`, err?.message || err)
    sendJson(res, 502, { code: "transcription-failed", message: String(err?.message || err) })
  }
}

function writeEndpoint(d) {
  const dir = supportDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, "local-api.json")
  const tmp = `${file}.tmp-${process.pid}`
  const payload = JSON.stringify({ port: d.port, token: d.token, apiVersion: "2", pid: process.pid })
  writeFileSync(tmp, payload, { mode: 0o600 })
  renameSync(tmp, file)
  d.endpointFile = file
}

function removeEndpoint(d) {
  try {
    const raw = readFileSync(d.endpointFile, "utf8")
    if (JSON.parse(raw).token === d.token) unlinkSync(d.endpointFile)
  } catch {}
}

function createDaemon(apiKey) {
  const d = {
    apiKey,
    refs: 0,
    server: null,
    port: 0,
    token: randomBytes(24).toString("hex"),
    active: null,
    nextId: 1,
    endpointFile: join(supportDir(), "local-api.json"),
    stopped: false,
    exitHandler: null,
  }
  return d
}

function startDaemon(d) {
  return new Promise((resolve, reject) => {
    d.server = createServer((req, res) => {
      handleRequest(d, req, res).catch((err) => {
        log("request failed:", err?.message || err)
        try {
          if (!res.headersSent) sendJson(res, 500, { code: "internal-error" })
          else res.end()
        } catch {}
      })
    })
    d.server.once("error", reject)
    d.server.listen(0, "127.0.0.1", () => {
      try {
        const address = d.server.address()
        d.port = address && typeof address === "object" ? address.port : 0
        writeEndpoint(d)
      } catch (err) {
        try {
          d.server.close()
        } catch {}
        reject(err)
        return
      }
      d.exitHandler = () => {
        try {
          removeEndpoint(d)
        } catch {}
        if (d.active) {
          try {
            d.active.proc.kill("SIGKILL")
          } catch {}
        }
      }
      process.on("exit", d.exitHandler)
      log(`listening on 127.0.0.1:${d.port}, endpoint ${d.endpointFile}`)
      resolve()
    })
  })
}

async function stopDaemon(d) {
  if (d.stopped) return
  d.stopped = true
  const g = globalThis
  if (g[SYMBOL] === d) delete g[SYMBOL]
  if (d.exitHandler) {
    try {
      process.off("exit", d.exitHandler)
    } catch {}
  }
  if (d.active) {
    const cap = d.active
    d.active = null
    await discardCapture(cap)
  }
  removeEndpoint(d)
  if (d.server) {
    await new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        resolve()
      }
      try {
        d.server.close(finish)
      } catch {
        finish()
        return
      }
      const t = setTimeout(finish, 500)
      if (typeof t.unref === "function") t.unref()
    })
  }
  log("stopped")
}

async function acquireDaemon(apiKey) {
  const g = globalThis
  let d = g[SYMBOL]
  if (d && d.ready) {
    await d.ready
  } else {
    d = createDaemon(apiKey)
    g[SYMBOL] = d
    d.ready = startDaemon(d).catch((err) => {
      if (g[SYMBOL] === d) delete g[SYMBOL]
      throw err
    })
    await d.ready
  }
  d.refs++
  return () => {
    d.refs = Math.max(0, d.refs - 1)
    if (d.refs === 0) return stopDaemon(d)
    return Promise.resolve()
  }
}

export default Plugin.define({
  id: "opencode-voice",
  async setup(ctx) {
    const opts = ctx && ctx.options
    const fromOptions = opts && typeof opts.groqApiKey === "string" ? opts.groqApiKey : ""
    const envKey = typeof process !== "undefined" && process.env ? process.env.VOICE_GROQ_API_KEY : ""
    const apiKey = String(envKey || fromOptions || "").trim()
    if (!apiKey) {
      console.error("[opencode-voice] missing Groq API key: set VOICE_GROQ_API_KEY or options.groqApiKey in opencode.json")
      return
    }
    try {
      const release = await acquireDaemon(apiKey)
      return () => {
        void release()
      }
    } catch (err) {
      console.error("[opencode-voice] failed to start dictation bridge:", err?.message || err)
    }
  },
})
