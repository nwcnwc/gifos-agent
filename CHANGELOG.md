# Changelog

## Unreleased

- `roomPassword`: the hosted room follows the configured password. The seat compares it with the room's own at every join:
  the same one changes nothing (a restart never sends anyone to the door), another one re-keys the room, and everyone who
  was in must type the new one. `meet.roomLock` says which: `kept`, `set` or `changed` (the camera example prints it). A
  seat whose kept password the door refuses tries the configured one. An empty `roomPassword` is refused.
- `audio.out.open({ rate })` with a rate the seat's port does not play (16000, 24000 and 48000 Hz) is resampled in the
  SDK to one it does, so 8 kHz camera sound (`security-camera.mjs --rtsp-audio`) or a 22050 Hz voice plays at its own
  speed and pitch. Before, it was played at 24 kHz: three times too fast for 8 kHz. The port's handle has `rate`.
- Python: a `join()` that is cancelled or times out (`asyncio.wait_for`, Ctrl+C) stops its Node seat (stdin closed so it
  leaves, then terminate and kill if it lingers). Before, the seat joined anyway with nobody driving it.
- Core mode: the signed core, its list and version.json are read with a cap applied as the bytes arrive (256 KB for the
  list, 8 MB a file, 64 KB for version.json) and a deadline per request (60 s, the body included); a body that fails
  mid-read is retried and then reported as `site-unreachable`. Before, an endless answer was held whole (out of memory)
  and a trickling one waited forever.
- `say()` never hangs. A say in flight now ends when its seat moves to a new core (`{ stopped: 'rejoin' }`) or the meeting
  ends (`{ stopped: 'closed' }`: a left, a dead seat process, close()), in Node and Python alike. Before, a release or a
  crashed core mid-speech left `await meet.say()` waiting forever, and a bot's reply loop never answered again.
- Browser mode: only the bot's own top-level page speaks for the meeting. An app frame on the page can no longer push
  events (a forged line, a 'left', media frames) into the SDK.
- Core mode: the profile folder (person key, room password, host key) is the owner's alone (folder 0700, file 0600), and
  a profile an older release made open is tightened when it loads; the same for the debug-log folder and the camera
  example's state folder (its systemd unit sets `UMask=0077`).
- Core mode: a core child that dies while pictures or calls go to it (out of memory, a crash, a fork that fails) ends the
  seat with `left` { why: 'core-exited' | 'core-failed' }; a call then answers "The meeting core stopped." Before, a
  send in the gap between the channel closing and the exit threw an uncaught ERR_IPC_CHANNEL_CLOSED and ended the agent.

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
