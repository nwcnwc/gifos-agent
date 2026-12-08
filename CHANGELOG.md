# Changelog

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
