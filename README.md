# opencode-voice

Voice dictation for **OpenCode Desktop (Rune 2.6+)** on Linux that puts the native microphone icon back next to the **Send** button — powered by your own Groq API key.

OpenCode 2.6.x only shows its built-in composer microphone when a Hex-compatible local API endpoint exists (`~/.local/share/hex/local-api.json`). This plugin implements that endpoint itself:

- records audio from the microphone with `pw-record` (PipeWire, 16 kHz mono WAV);
- trims pauses and silence with adaptive RMS detection;
- transcribes speech through Groq (`whisper-large-v3`);
- returns the text to OpenCode, which inserts it at the composer caret;
- cleans up its endpoint file when OpenCode exits or the plugin unloads.

No Hex app, no local speech models, and no DOM hacks — OpenCode draws its own native mic button.

## Requirements

- Linux with PipeWire and `pw-record` in `PATH`
  - Fedora: `sudo dnf install pipewire-utils`
  - Debian/Ubuntu: `sudo apt install pipewire-bin`
- OpenCode Desktop 2.6.1 or newer (Rune build with server plugin support, `@opencode/plugin`)
- A Groq API key with access to `whisper-large-v3` — create one at <https://console.groq.com/keys>

## Installation

1. Clone the plugin into your OpenCode plugins folder:

   ```bash
   git clone https://github.com/ghtx280/opencode-voice.git \
     ~/.config/opencode/plugins/opencode-voice
   ```

2. Add the plugin to `~/.config/opencode/opencode.json`:

   ```json
   {
     "plugins": [
       {
         "package": "/home/YOUR_USER/.config/opencode/plugins/opencode-voice",
         "options": {
           "groqApiKey": "gsk_your_key_here"
         }
       }
     ]
   }
   ```

   Use an absolute path in `package` (replace `YOUR_USER` with your username).
   If you already have a `"plugins"` array, add just this object to it.

3. Restart OpenCode Desktop (or reload plugins in it).

After the restart, the microphone icon should appear in the session composer immediately before **Send**, just like OpenCode's built-in dictation.

## Configuration

| Where | Name | Description |
| --- | --- | --- |
| `opencode.json` → plugin `options` | `groqApiKey` | Groq API key used for transcription. Required unless `VOICE_GROQ_API_KEY` is set. |
| Environment | `VOICE_GROQ_API_KEY` | Alternative way to provide the Groq API key. Takes precedence over `groqApiKey`. |

The transcription model is `whisper-large-v3`. Audio is sent to the Groq API at `https://api.groq.com/openai/v1/audio/transcriptions`.

## Usage

1. Click the microphone icon next to **Send** (or press OpenCode's dictation shortcut, `Shift+Cmd+M` / `⇧⌘M` by default). Recording starts; the icon turns into a stop button.
2. Speak.
3. Click the stop button (or press the shortcut again). Pauses and silence are trimmed and the recording is transcribed with Groq.
4. The recognized text is inserted at the current cursor position in the composer.

Press `Esc` while recording to cancel without inserting anything.

## How it works

The plugin's server part starts a small HTTP server bound to `127.0.0.1` on a random port and writes the endpoint descriptor (`{port, token, apiVersion, pid}`) to:

```
~/.local/share/hex/local-api.json
```

The file is created with mode `0600`; every request must present the random bearer token. OpenCode watches that file, shows its native mic button, and talks to the server using its Hex client protocol:

- `GET /capabilities`
- `POST /dictations` — start a capture with `pw-record`
- `POST /dictations/:id/heartbeat`
- `POST /dictations/:id/finish` — stop recording, trim silence, transcribe via Groq
- `POST /dictations/:id/cancel` — stop recording and discard the file

Temporary WAV files live in the system temp directory and are deleted after transcription or cancellation, and the endpoint file is removed on exit.

## Troubleshooting

- **Microphone icon does not appear**
  - Restart OpenCode Desktop completely.
  - Make sure the plugin loads: check `~/.local/share/opencode/log/opencode.log` for `opencode-voice`.
  - Verify `~/.local/share/hex/local-api.json` exists while OpenCode is running.
  - Check that `pw-record` is available: `command -v pw-record`.
- **Stale endpoint after a crash** — remove the file and restart OpenCode:
  ```bash
  rm -f ~/.local/share/hex/local-api.json
  ```
- **"Hex heard nothing" / nothing is transcribed** — the recording was silent or the microphone is muted; check input devices with `wpctl status`.
- **Transcription failed** — verify the Groq API key, network access, and Groq rate/quota limits.
- **No Groq key configured** — set `options.groqApiKey` in `opencode.json` or export `VOICE_GROQ_API_KEY` before starting OpenCode.

## License

MIT — see [LICENSE](LICENSE).
