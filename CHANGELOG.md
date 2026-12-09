# Changelog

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
