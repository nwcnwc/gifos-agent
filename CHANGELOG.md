# Changelog

## 0.9.0

A plain join() now joins without a browser (the meeting's signed core). Pass { core: false } for the browser bot.

- What changes for you: `join(url, opts)` runs the meeting's own GifOS-signed core in a sandboxed child process (Node 22+)
  unless you pass `core: false`. `core: true` still works and now says what the default says, so you may drop it.
  Python's `join()` follows (`core=True` by default, `core=False` for the browser); Python package 0.4.0. The stdio seat
  (`gifos-agent-stdio`) takes the same switch: `"core": false` in the join opts for a browser.
- A browser is still needed for: playing a file to the Stage (`meet.stage.play`, `meet.stage.playing`,
  `meet.stage.stop`: the page's own Rebroadcast sheet), for driving your own Playwright (`headless`, `chromium`, `args`,
  and `connect(page)`), and for any code that reaches into `meet.page` or `meet.browser`. We found no recording, snapshot or
  speech-to-text of the bot's own in this package; if you built those over the browser's page, add `core: false`.
- No silent fallback. If the core cannot run here (Node older than 22, a missing media module, a site whose core is not
  signed by GifOS, an older core), `join()` rejects with `code: 'core-unavailable'` and the message ends with
  "To use a browser instead (it needs Playwright), pass { core: false }." Nothing opens a browser for you.
- A browser-only option (`headless`, `chromium`, `args`) without `core: false` rejects with `code: 'invalid-option'`
  naming the option and `{ core: false }`. The mode is never guessed from your options. `camera: 'h264'` is core only and now
  rejects with `{ core: false }`.
- The Stage's file player on a core seat rejects with the new `code: 'not-on-core'` (before: a plain error, and
  `meet.stage.playing()` quietly answered `null`). New exports: `joinMode`, `BROWSER_ONLY_OPTIONS`.
- The core-unavailable messages no longer carry their own "join without { core: true }" sentence (it would now be
  wrong); `join()` adds the one above. Calling `coreTransport()` directly gives the plain reason.
- `gifos-agent-stdio` leaves the voice on in core mode (it was forced off there), so Python's `say()` without a `tts=`
  uses the seat's kokoro-js on the core as it did in the browser.
- Footprint, measured in our rig: about 0.2-0.35 GB and under a tenth of a core for a core seat, against about 2 GB and
  half a core for the browser bot.

## 0.8.2

- A full door is not the end of a core seat. A seat turned away at a full hosted room now reports `full` ({ limit }) and
  `state().full`, with `joined` false and `left` empty, and keeps knocking (a place opens, or a plan right it holds is
  shown at the next knock). Before, the page reported `left: 'manual'`, `join()` rejected and closed the seat, and a seat
  holding a subscription or pass that admits at a full door never got to use it. `join()` now rejects at `joinMs` with
  "The room is full (limit N) ..." when the door never opened. New event: `full`.
- Errors say what they are. Every error `join()`, `coreTransport()` and `Meeting.call` raise now carries a stable `code`
  (`password`, `full`, `left`, `timeout`, `core-unavailable`, `site-unreachable`, `browser-unavailable`, `page-not-ready`,
  `invalid-option`, `lock-failed`, `closed`, `page-error`; table in the README). Messages are unchanged. A host that
  chooses between the core and a browser reads the code: only `core-unavailable` means the core cannot run here.
  New export: `ERROR_CODES`.
- A `join()` whose seat ended before its wait started no longer raises an unhandled rejection (it crashed a Node process).
  A room that turns the seat away at the door early is handled on both transports.
- A camera follows the room's send ladder. When the room asks a core seat's camera to send less (or more), the camera source
  gets the new frame rate and bitrate (`camera.tune` event; `onTune` on the SDK camera) and, where the source can change
  its rate (the `h264File` and `h264Process` sources do), it changes it. A source that cannot is left alone.
- Unchanged: a plain `join()` still drives the meeting page in a browser (Playwright); the core is chosen per call with `{ core: true }`.

## 0.8.1

- A camera stays on the air through a GifOS release. When a core seat moves to a new release it now says `rejoined`
  only once it is seated again (`rejoining` marks the start, `seated` is in the event), and every port opened through
  the Meeting (the H.264 camera, `audio.out`, `video.out`, `audio.in`, `video.in`) opens again on the new seat with the
  same settings and the same handle. Before, a camera whose seat took more than a few seconds to knock stayed off for
  viewers while the encoder kept running. New events: `port.reopened`, `port.lost`.
- `pipeCamera` keeps one camera handle for the feed's life; `stats()` adds `sent`, `lastSentAt` and `live`.
- `examples/security-camera.mjs`: logs `camera on` again after a rejoin, writes `sent`, `live` and `lastSentMsAgo` to
  health.json, and exits (for its supervisor to restart it) when the camera has been off the air for two minutes.
- Python 0.3.1: `audio_in()` opens again after a rejoin, and the same iterator goes on.

## 0.8.0

- Core mode is on by default: `join(url, { core: true })` runs the meeting's signed core in a sandboxed child with the Node
  media plane, with no browser, and needs no environment variable. `core: true` stays an explicit choice per join.
- Breaking: the `CORE_MODE` and `CORE_MODE_OFF` exports are removed (src/flags.js is gone). The `GIFOS_CORE_MODE` variable is
  ignored, so remove it from scripts and systemd units (the camera unit no longer sets it).
- audio.out `write(pcm, { text })`: the words of streamed audio become the agent's own transcript line.

## 0.7.0

- Cameras and 24/7 TV channels with no browser: `examples/security-camera.mjs` hosts a room from a Raspberry Pi
  (Pi 4 or Pi 5, auto-detected), an IP camera over RTSP, or any H.264 encoder, as a private camera or a broadcast
  channel (`--cast`) on gifos.tv. Full guide in `docs/security-camera.md`.
- `--list` / `--unlist` (with `--desc`, `--category`, `--tags`, `--lang`, `--no-thumbnail`): the camera lists itself on
  gifos.tv from its own first picture, and `--unlist` is a one-errand run that never opens the camera.
- ffmpeg rotate/flip (`--rotate 180`, `--hflip`, `--vflip`): the Pi 5 turns the picture in ffmpeg; the Pi 4 keeps sensor flips.
- Password files (`--host-password-file`, `--room-password-file`), `--size`, `--fps`, `--bitrate`, `--owner`, `--help`.
- systemd unit fixes: absolute `NODE`, quoted `CAMERA_ARGS`, host password from a file, state under `~/.local/state`,
  memory limits sized for the explicit-content check, watchdog.
- Node 22 check: the camera says "This camera needs Node 22 or later" instead of failing later.
- Docs: one tap on a TV channel turns the sound on and shows the picture clear.
