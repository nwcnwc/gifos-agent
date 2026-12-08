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

- ONNX Runtime's native CPU build (Linux x64 and arm64, macOS, Windows): the SDK downloads the pinned `onnxruntime-node`
  package once from the npm registry, checks it against its pinned SHA-512 and keeps only this computer's build (an
  `onnxruntime-node` you installed yourself is used first). Where there is none (32-bit ARM, no registry) the SDK downloads
  ONNX Runtime's WebAssembly build instead, slower and larger, and says so in its log.
- `ffmpeg` on the PATH, to decode the camera's latest keyframe when the check looks (`sudo apt install ffmpeg`).
- The models are downloaded once from the GifOS model host, checked byte for byte against their published SHA-256, and kept
  in the profile folder (`xv-cache`).

Nothing is loaded until a picture needs checking, and everything is released a minute after none does. The camera looks
at its own picture on a phone's schedule (one look every few seconds, at most a few percent of one core). A picture is
held, and viewers see a plain grey picture, until its first look passes, while a look finds it explicit, and whenever the
check cannot run (no `ffmpeg`, a model or runtime that will not download): a camera that cannot check
never sends its picture where a check is required.

Memory: the first model needs about 100 MB more. The second, confirming model (used only when the first finds a picture
suspect) needs about 450 MB more, so on a board with less than about 1 GB of memory the SDK does not load it: a suspect
picture is then held until the first model sees it clean again. A Pi Zero 2 W (512 MB) therefore runs the check with the
first model only; a Pi 4 with 2 GB or more runs both.

Use a 64-bit OS. On a 32-bit one (a Pi 4 on 32-bit Raspberry Pi OS: armhf) there is no native ONNX Runtime, so the check
runs on the WebAssembly build. Measured on a Pi 4 (2 GB free): the camera burst to a full core and about 750 MB every
minute or so, and its first look had still not passed after 6 minutes, so viewers saw only the held grey picture. The
same camera on a 64-bit Pi 5 (native ONNX Runtime and ffmpeg): viewers saw the camera clear 1.7 s after joining
(640x360, 14 fps); the seat used a median 8% of one core (bursts to half a core while it looks) and about 650 MB.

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

## An IP camera (RTSP)

Any network camera that streams H.264 over RTSP (most security cameras do) can be the picture instead of a camera
module. The SDK speaks RTSP itself (`rtspCamera`, no ffmpeg) and passes the camera's pictures on as they are: no decode,
no re-encode, so any small computer on the camera's network will do (on an x86 test box the bridge took about 1% of one
core and 55 MB of memory; the whole camera seat's memory is under Measured below).

```bash
GIFOS_CORE_MODE=1 GIFOS_HOST_PASSWORD='...' GIFOS_ROOM_PASSWORD='...' \
GIFOS_RTSP_URL='rtsp://viewer:camera-password@192.168.1.64:554/stream1' \
  node node_modules/@gifos-app/agent/examples/security-camera.mjs driveway --state /var/lib/gifos-camera
```

`--rtsp URL` works too, but `GIFOS_RTSP_URL` keeps the camera's password out of the process list (put it in the
service's `EnvironmentFile`). The user name and password never reach a log line, an event or `health.json`: every URL
there reads `rtsp://***@host/...`. Basic and Digest logins are both spoken; give the camera a user of its own that can
only view. The stream path is the camera maker's (`/stream1`, `/Streaming/Channels/101`, `/cam/realmonitor?channel=1&subtype=0`,
`/axis-media/media.amp`...): the camera's manual or its RTSP settings page names it.

`--rtsp-transport`:

- `tcp` (the default): the pictures ride inside the RTSP connection. Works through any firewall and never loses a
  packet on a busy network.
- `udp`: the pictures come on their own ports. A little less delay on a clean local network; a lost packet costs the
  picture until the next keyframe.
- `auto`: UDP, and TCP from then on when no picture arrives over UDP within 3 seconds.

`--rtsp-audio` also carries the camera's sound when it is G.711 (PCMU or PCMA, 8 kHz). AAC and other sound is not
carried (said once in the log).

### The camera's settings

Set these in the camera's video (encoding) settings for the stream you give:

- **Codec H.264.** H.265 (HEVC) is refused with a plain error and no retry: browsers in a meeting decode H.264, and the
  camera is never re-encoded. "H.264+" / "Smart codec" modes are fine as long as the codec is H.264.
- **No B-frames.** Browsers show WebRTC pictures only in display order. A camera that sends B-frames (pictures out of
  display order) keeps working, but the SDK leaves the B-frames out, so viewers see fewer pictures a second (with two
  B-frames per P-frame, a third of them), and with a "B-pyramid" only the pictures from each keyframe to the first
  B-frame. The log and `health.json` (`problem`) say so once. Turn them off: a "B-frame" or "GOP" setting set to 0, or
  the H.264 profile set to Baseline. Most security cameras send none.
- **Keyframe (I-frame) interval 1 to 2 seconds** (at 15 fps: 15 to 30). RTSP has no way to ask a camera for a keyframe,
  so a viewer who joins or lost the picture waits for the next one.
- **15 to 25 fps, 640x360 to 1280x720, a constant or capped bit rate of 0.5 to 2 Mbit/s** suit most viewers' phones.
  Every viewer gets the camera's own stream, so a lower "sub-stream" is often the better choice for many viewers.

### What happens when things go wrong

- The camera reboots, the network drops or the stream stops: the SDK tries again after 1, 2, 4 ... 30 s (back to 1 s
  after a good minute). Viewers keep the room and see the picture again at the camera's first keyframe after it is
  back. `health.json` keeps `ok: true` and the example waits up to 5 minutes for pictures before it exits.
- A stream that stays connected but sends nothing for 10 s is ended and started again.
- A wrong user name or password: `the camera refused the user name or password (401)`, in the log and in
  `health.json` (`problem`), and the SDK tries again only after 1, 2, 4 ... 10 minutes: many cameras lock a user out
  after a few failed logins.
- `health.json` also carries `rtsp`: the transport, the stream's profile and size, pictures, keyframes, lost packets,
  reconnects and the last error.

### Measured

A test camera on the local network (H.264 baseline, main and high profiles, 640x360 at 15 fps and 1280x720 at 25 fps),
one viewer, 60 s runs:

| | |
|---|---|
| Chrome, Firefox (OpenH264), Safari's engine | every profile shown at the camera's full frame rate, no lost pictures |
| first picture after the viewer is let in | about 2 s |
| camera clock to viewer screen | about 50 ms over TCP and UDP (plus the camera's own encode delay, often 100-300 ms) |
| camera stream paused 5 s | one 5 s freeze, then on with no reconnect |
| camera server restarted (3 s down) | picture back about 8 s after it went (back-off 1 + 2 + 4 s) |
| memory of the whole seat (x86) | the SDK process about 85 MB and the core's about 125 MB; while the explicit-content check's models are loaded the SDK process holds about 390 MB (about 570 MB at its peak while they load) |
| high profile with two B-frames per P-frame | before: 2 pictures a second and a keyframe ask on nearly every picture; now 16 of 25 a second, smooth |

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
Stage, a first-time viewer of the gifos.tv channel taps once: that one tap turns the sound on and, where the room allows a viewer-tap clear, shows the Stage clear (the viewer's own explicit-content check still runs and can blur it; a host's Blur for all, or a room with no clear right, keeps it blurred and only the sound comes on); `--listed` keeps its gifos.tv listing live) leaves out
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
