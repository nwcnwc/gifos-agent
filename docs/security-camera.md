# A security camera with no browser

A small computer with a camera module can hold a private GifOS meeting and show its camera there. The camera module's
hardware H.264 encoder does the only heavy work: the meeting's core (core mode, no browser) takes each encoded picture as
it is and sends it to each viewer over that viewer's own encrypted connection (DTLS-SRTP, as for any camera). Nothing is
decoded or encoded again on the camera.

## What you need

- A Raspberry Pi with a camera module and a hardware H.264 encoder: a Pi Zero 2 W or a Pi 4 (a Pi 5 has no hardware
  encoder). Raspberry Pi OS with `rpicam-vid` (older releases call it `libcamera-vid`).
- Node 22 or later (`node -v`), and this package: `npm install @gifos-app/agent`.
- Two passwords: the host password (it makes the camera the room's host) and the room password (viewers type it).

## Who sees the camera clear

The room is a hosted room: the camera is its host, and it shows its picture with No blur. In a hosted room a tile is
clear when a password is set, the host is present and that tile's owner chose No blur. Viewers need no camera of their
own. Anyone without the room password stays at the door.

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
`lastPictureMsAgo`, `keyframeAsks`) and exits non-zero when it cannot keep the camera on the air: the encoder stopped, no
picture for 30 seconds, or it has not been the room's host for two minutes. When GifOS releases a new version it exits
0 so it starts again on the new release. A supervisor brings it back:

```ini
# /etc/systemd/system/gifos-camera.service
[Unit]
Description=GifOS security camera
After=network-online.target
Wants=network-online.target

[Service]
User=camera
Environment=GIFOS_CORE_MODE=1
# small boards (512 MB): fewer malloc arenas and a small young generation for this process too (the core's process
# gets both from the SDK)
Environment=MALLOC_ARENA_MAX=2
EnvironmentFile=/etc/gifos-camera.env
# /etc/gifos-camera.env (mode 600): GIFOS_HOST_PASSWORD=...  GIFOS_ROOM_PASSWORD=...
WorkingDirectory=/opt/gifos-camera
ExecStart=/usr/bin/node --max-semi-space-size=2 node_modules/@gifos-app/agent/examples/security-camera.mjs porch --state /var/lib/gifos-camera
Restart=always
RestartSec=5
StateDirectory=gifos-camera

[Install]
WantedBy=multi-user.target
```

`systemctl enable --now gifos-camera`. A watchdog can also read `health.json`: a file older than 30 seconds, or
`ok: false`, means the camera is down. The seat's profile (its person key and the room's host key) lives in
`<state>/profile`, so the camera comes back as the same host of the same room, and it leaves the door password as it is.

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
