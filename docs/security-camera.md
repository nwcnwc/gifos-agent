# A security camera with no browser

A small computer with a camera module can hold a private GifOS meeting and show its camera there. The camera module's
hardware H.264 encoder does the only heavy work: the meeting's core (core mode, no browser) takes each encoded picture as
it is and sends it to each viewer over that viewer's own encrypted connection (DTLS-SRTP, as for any camera). Nothing is
decoded or encoded again on the camera.

## What you need

- A Raspberry Pi with a camera module and a hardware H.264 encoder: a Pi Zero 2 W or a Pi 4 (a Pi 5 has no hardware
  encoder). Raspberry Pi OS with `rpicam-vid` (older releases call it `libcamera-vid`).
- Node 22 or later (`node -v`), and this package: `npm install @gifos-app/agent`.
- `ffmpeg`, for the explicit-content check (below).
- Two passwords: the host password (it makes the camera the room's host) and the room password (viewers type it).

## Who sees the camera clear

The room is a hosted room: the camera is its host, and it shows its picture with No blur. In a hosted room a tile is
clear when a password is set, the host is present and that tile's owner chose No blur. Viewers need no camera of their
own. Anyone without the room password stays at the door.

## The explicit-content check

Rooms where a check is required (every room listed on gifos.tv, every open room, and a hosted room unless its paid host
turned "Block explicit content" off) check every camera picture before it leaves, on this computer, exactly as a browser
does: the same models, the same rules. The SDK runs them:

- `onnxruntime-node` (installed with this package as an optional dependency; Linux x64 and arm64, macOS, Windows). Where
  it cannot install (32-bit ARM) the SDK downloads ONNX Runtime's WebAssembly build instead: slower and larger.
- `ffmpeg` on the PATH, to decode the camera's latest keyframe when the check looks (`sudo apt install ffmpeg`).
- The models are downloaded once from the GifOS model host, checked byte for byte against their published SHA-256, and kept
  in the profile folder (`xv-cache`).

Nothing is loaded until a picture needs checking, and everything is released a minute after none does. The camera looks
at its own picture on a phone's schedule (one look every few seconds, at most a few percent of one core). A picture is
held, and viewers see a plain grey picture, until its first look passes, while a look finds it explicit, and whenever the
check cannot run (no `ffmpeg`, a model that will not download, `onnxruntime-node` missing): a camera that cannot check
never sends its picture where a check is required.

Memory: the first model needs about 100 MB more. The second, confirming model (used only when the first finds a picture
suspect) needs about 450 MB more, so on a board with less than about 1 GB of memory the SDK does not load it: a suspect
picture is then held until the first model sees it clean again. A Pi Zero 2 W (512 MB) therefore runs the check with the
first model only; a Pi 4 with 2 GB or more runs both.

## Viewers

Any browser that decodes H.264 sees the picture: Chrome, Edge, Safari on a Mac, iPhone and iPad, and Firefox (it
fetches its H.264 decoder, OpenH264, on its own). A browser without an H.264 decoder sees the camera's tile but no
picture: the camera never re-encodes.

## Run it

```bash
GIFOS_CORE_MODE=1 GIFOS_HOST_PASSWORD='...' GIFOS_ROOM_PASSWORD='...' \
  node node_modules/@gifos-app/agent/examples/security-camera.mjs porch --state /var/lib/gifos-camera
```

It runs `rpicam-vid -t 0 -n --codec h264 --inline --intra 15 --profile baseline ... -o -` and prints the room's link.
Give your own encoder after `--` (any program that writes Annex B H.264 to stdout), or `--file test.h264` to play a
recording. Two encoder settings matter:

- `--inline` repeats the stream's parameter sets before every keyframe, so a viewer can start at any of them.
- `--intra N` is the keyframe interval in pictures. A viewer that lost the picture asks for a keyframe; an encoder behind
  a pipe cannot be asked, so it waits at most N pictures (15 at 15 fps: one second).

## Keep it running

The example writes `<state>/health.json` every 5 seconds (`ok`, `joined`, `host`, `people`, `pictures`,
`lastPictureMsAgo`, `keyframeAsks`, `rejoins`, `cameraReopens`, `rssMb`) and exits non-zero when it cannot keep the
camera on the air: the encoder stopped, no picture for 30 seconds, or it has not been the room's host for two minutes.

GifOS releases need no restart. The seat's core follows the site by itself: when it must move to a new release (the
oldest release that can still meet rises past it, the meet floor) it comes back in the same room on the new signed core,
and the example opens the camera again there while the encoder keeps running (viewers see a short gap). A camera that is
on the air, or hosts on a paid plan or pass, is a meeting that must not be interrupted, so an ordinary release does not
move it on its own; the meet floor always does.

`examples/systemd` has a systemd USER unit for any number of cameras (`gifos-camera@<name>.service`, its settings in
`~/.config/gifos-camera/<name>.env`, mode 600), a watchdog (`camera-watchdog.sh`, run every minute by
`gifos-camera-watchdog@<name>.timer`) that restarts a camera whose `health.json` is older than 60 seconds or says
`ok: false` (a process that hangs is what systemd cannot see by itself), and the install steps at the top of the unit:

```sh
mkdir -p ~/.config/systemd/user ~/.config/gifos-camera
cp examples/systemd/gifos-camera@.service examples/systemd/gifos-camera-watchdog@.* ~/.config/systemd/user/
cp examples/systemd/camera-watchdog.sh ~/.config/gifos-camera/
$EDITOR ~/.config/gifos-camera/porch.env && chmod 600 ~/.config/gifos-camera/porch.env
systemctl --user daemon-reload
systemctl --user enable --now gifos-camera@porch.service gifos-camera-watchdog@porch.timer
loginctl enable-linger "$USER"
```

`porch.env` for a private camera:

```ini
GIFOS_HOST_PASSWORD=...
GIFOS_ROOM_PASSWORD=...
GIFOS_AGENT=/opt/gifos-agent
NODE=/usr/bin/node
CAMERA_ROOM=porch
CAMERA_NAME=Porch (Sam's camera)
```

A camera channel (a broadcast on the Stage anyone with the link can watch; with a plan or pass that carries a clear
Stage, each viewer taps the blurred Stage once to see it clear; `--listed` keeps its gifos.tv listing live) leaves out
the room password and adds:

```ini
CAMERA_ARGS=--cast --credentials /home/me/pass.gif --listed https://gifos.tv/...
CAMERA_ENCODER=-- ffmpeg -loglevel error -rtsp_transport tcp -i rtsp://user:pass@camera/stream -c copy -f h264 -
```

The seat's profile (its person key and the room's host key) lives in the state folder
(`~/.local/state/gifos-camera/<name>/profile`), so the camera comes back as the same host of the same room, and it leaves
the door password as it is.

## In your own program

```js
import { join, h264Process, pipeCamera } from '@gifos-app/agent';
const meet = await join('https://gifos.app/meet#room=porch', {
  name: "Porch (Sam's camera)", core: true, camera: 'h264', hostPassword, roomPassword, voice: false,
});
const feed = await pipeCamera(meet, h264Process('rpicam-vid', ['-t', '0', '-n', '--codec', 'h264', '--inline', '--intra', '15', '-o', '-']));
```

`meet.video.out.open({ codec: 'h264' })` is the lower level: `write(accessUnit, captureMs)` per picture, and
`onKeyframe(fn)` when a viewer asks for a keyframe (ask your encoder for one if it can).
