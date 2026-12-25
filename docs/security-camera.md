# Cameras and TV channels with no browser

A small computer with a camera can be on GifOS with no browser and no screen, in one of two ways:

- **A TV channel** (`--cast`): a GifOS Broadcast that anyone with the link can watch, listed on
  [gifos.tv](https://gifos.tv) so people can find it. A Raspberry Pi camera on a bird feeder, a street, a shelf.
- **A private camera** (a security camera): a hosted meeting with a room password. Only people who know the
  password see it.

Either way the camera is the room's host. The meeting's own core runs on the camera computer (core mode, no
browser) and sends each H.264 picture, as it is, to each viewer over that viewer's own encrypted connection
(DTLS-SRTP, as for any camera). Viewers need nothing but a browser.

## Quick start: a TV channel from a Raspberry Pi camera

You need:

- A Raspberry Pi 5, 4, 3 or Zero 2 W with a camera module, on **64-bit** Raspberry Pi OS (Bookworm or later; `uname -m`
  says `aarch64`). `rpicam-hello --list-cameras` lists the camera.
- **Node 22 or later.** Raspberry Pi OS ships an older Node (`node -v`); the camera refuses to start on Node 20 or
  older. Install Node 22 next to it (below).
- `ffmpeg` (`sudo apt install ffmpeg`): a Pi 5 encodes with it, and every camera uses it for the explicit-content check.
- A host password you make up. It makes this camera the room's host; keep it in a file only you can read.
- For viewers to see the camera **clear**: a GifOS plan's subscription file or a pass (a `.gif`) whose line items
  include a clear Stage. Without one the channel works, but viewers see the picture blurred.

**1. Node 22**, from nodejs.org, checked against its published checksum (no root needed):

```sh
mkdir -p ~/.local/node22 && cd ~/.local/node22
curl -fsSLO https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt
F=$(grep -o 'node-v22[^ ]*-linux-arm64\.tar\.xz' SHASUMS256.txt)
curl -fsSLO "https://nodejs.org/dist/latest-v22.x/$F" && sha256sum -c --ignore-missing SHASUMS256.txt
tar -xJf "$F" --strip-components=1
export PATH="$HOME/.local/node22/bin:$PATH"
node -v          # v22.something
```

**2. The package**, in a folder of its own, and the host password in a file:

```sh
mkdir -p ~/my-channel && cd ~/my-channel
npm install @gifos-app/agent
(umask 077; printf '%s\n' 'pick-a-long-host-password' > host-password.txt)
```

Copy your plan or pass file next to it (here `pass.gif`).

**3. Try it** (Ctrl+C stops it):

```sh
node node_modules/@gifos-app/agent/examples/security-camera.mjs my-shelf-cam --cast \
  --host-password-file host-password.txt --credentials pass.gif \
  --name "Shelf cam (Sam's camera)" --list "Shelf cam" --desc "A camera on a shelf." --category chat \
  --size 640x360 --fps 15 --bitrate 800000 --state ./state
```

It joins, prints the room's link (`"ev":"joined"`), starts the camera, lists the channel on gifos.tv and prints
`Listed on gifos.tv: https://gifos.tv/...`. Open that address on your phone: the channel shows **Live** within a
minute. `node .../security-camera.mjs --help` lists every option.

- `my-shelf-cam` is the room's name. With the same host password it is always the same room, the same link and the
  same listing.
- The thumbnail on gifos.tv is a still of the camera (640x360, taken about 10 seconds after the camera starts), made on
  the Pi and checked there by the same explicit-content check as the video. It is used only while viewers may see the
  camera clear (with `--credentials`), never for a held picture; otherwise the listing gets the standard picture and the
  log says why, and the next start tries again. `--no-thumbnail` always uses the standard picture.
- Run it again with the same flags and nothing new is sent to gifos.tv; change `--list`, `--desc`, `--category`,
  `--tags` or `--lang` and the listing is updated. A run with `--unlist` (and the same room, host password and
  `--state`) takes it off gifos.tv and exits without opening the camera.

> **If the camera says "This GifOS release cannot list a room from a seat yet"**: the live GifOS release is older
> than the camera's listing support. The camera stays on the air (unlisted). List it once from any browser (a phone is
> fine; the camera need not be running):
>
> 1. Open the room's link the camera printed (`The room: https://gifos.app/cast#room=...`) and save a name if asked.
> 2. **More** > **Host** > **Host password**, type the host password, press **Use host password**.
> 3. In the **Stream link** card press **Publish to GifOS.tv**, give a title (the rest is optional), press **Publish**.
>    It ends with the listing's address, `https://gifos.tv/<room>/<16 letters and digits>`.
> 4. Run the camera with `--listed <that address>` in place of `--list ...` (also in `CAMERA_ARGS` under systemd). It
>    prints `Keeping the gifos.tv listing live: ...` and keeps it live from then on; close the browser.
>
> To take that listing off gifos.tv later, press **Listed: stop listing** in the Stream link card of the same browser
> that published it (another browser shows Publish: publish again there, then Stop listing).

**4. Keep it running** with systemd (it starts at boot and comes back after a crash): see
[Keep it running](#keep-it-running).

## The camera's encoder

The camera example has the Raspberry Pi camera module built in and picks the line by the board; `--camera` picks it
by hand. Every line makes baseline H.264 with no B-frames, the stream's parameter sets before every keyframe (a viewer
can start at any of them) and one keyframe a second (a viewer who lost the picture waits at most a second: an encoder
behind a pipe cannot be asked for one).

- **Pi 4, Pi 3, Pi Zero 2 W** (`--camera pi`): the board's hardware H.264 encoder.

  ```sh
  rpicam-vid -t 0 -n --codec h264 --inline --intra 15 --profile baseline --level 4 \
    --width 1280 --height 720 --framerate 15 -b 1200000 -o -
  ```

- **Pi 5** (`--camera pi5`, the default on a Pi 5): a Pi 5 has no H.264 encoder, so `rpicam-vid` hands raw pictures
  to ffmpeg's libx264:

  ```sh
  rpicam-vid -t 0 -n --width 1280 --height 720 --framerate 15 --codec yuv420 -o - 2>/dev/null \
    | ffmpeg -loglevel error -f rawvideo -pix_fmt yuv420p -s 1280x720 -r 15 -i - \
        -c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -bf 0 -g 15 \
        -b:v 1200k -maxrate 1200k -bufsize 1200k -x264-params repeat-headers=1 -f h264 -
  ```

  Measured on a Pi 5 (camera module v1, OV5647), the encoder's share of one core: 640x360 at 10 fps, 0.6 Mbit/s, about
  5% (rpicam-vid 2%, ffmpeg 3%); with libx264 at 1280x720, 15 fps about 20%, 30 fps about 32%; 1920x1080, 15 fps about
  30%, 30 fps about 62%. A Pi 5 with no cooler throttles when hot (`vcgencmd measure_temp`, `vcgencmd get_throttled`):
  pick 640x360 or 1280x720 at 15 fps and give it a heatsink or the active cooler.

- **Size, rate, bits**: `--size 1280x720 --fps 15 --bitrate 1200000` (the defaults) feed either line. 640x360 at
  15 fps and 0.6 to 0.8 Mbit/s suits most phones; 1280x720 at 1.2 Mbit/s is sharp.
- **Mounted upside down or mirrored**: `--rotate 180` (both flips), or `--hflip` / `--vflip` alone. The camera turns
  pictures only by 180 degrees; mount it level or upside down. On a Pi 5 the turn happens in ffmpeg (`-vf hflip,vflip`
  after `-i -`), not with `rpicam-vid --hflip --vflip`; do the same in an encoder line of your own.
- **One program on the camera at a time**: while a camera is on air, do not run any other `rpicam-*` or libcamera
  program on that computer, not even `rpicam-hello --list-cameras` or an `rpicam-still` for a thumbnail. Starting one
  clears the camera sensor's flips under the running stream, even when it cannot get the busy camera: a camera that
  `rpicam-vid --hflip --vflip` turned shows upside down, with its colours off, until it restarts. The ffmpeg turn above
  is immune; a Pi 4 (hardware encoder, sensor flips) needs a restart of the camera if it happens.
  `--unlist` never opens the camera.
- **An IP camera (RTSP)**: `GIFOS_RTSP_URL='rtsp://viewer:password@192.168.1.64:554/stream1'` in place of the
  camera module; its pictures are passed on with no decode (see [An IP camera](#an-ip-camera-rtsp)).
- **Anything else** (a USB webcam through ffmpeg, a recorder): give your own encoder after `--`: any program that
  writes Annex B H.264 to stdout with the settings above. `--file test.h264` plays a recording (a test).

## The name, the title and the badge

- `--name` is the camera's seat in the room: the name on its tile on the Stage, the way every seat has one. GifOS
  requires an agent's name to say whose it is, so it must end with the owner in parentheses: `"Shelf cam (Sam's
  camera)"`. Or give `--name "Shelf cam" --owner Sam`. At most 40 characters. A plain `--name "Shelf cam"` is refused
  with that sentence.
- `--list "Title"` is the channel's public title on gifos.tv; `--desc`, `--category` (talk music gaming faith family
  education news sports tech art business film chat), `--tags` (up to 3) and `--lang` go with it. They are not the
  seat's name and need no owner.
- On gifos.tv a camera channel carries the badge **Bot host**: its host is an agent seat (this camera), not a person
  in a browser. The badge is set by GifOS from the host seat and cannot be changed; a person hosting from a page shows
  **Live**, a video playing on the Stage **Prerecorded**.

## Who sees the camera clear

- **A TV channel** (`--cast`): anyone with the link (or who finds it on gifos.tv) watches; no room password. The Stage
  is clear only when the camera's host holds a plan or pass with a clear Stage (`--credentials`). Viewers then see
  the picture blurred and muted at first and **tap once**: the one tap turns the sound on and the picture clear. They
  need no plan, no account and no camera of their own. Without `--credentials`, viewers see the picture blurred.
- **A private camera** (`--room-password-file`): the room is a hosted room with a door password. A tile is clear when
  a password is set, the host is present and the tile's owner chose No blur; the camera does. Anyone without the room
  password stays at the door.

## Secrets

- The host password: `--host-password-file <file>` (mode 600). It never appears on a command line, in the process
  list or in a log, and there is one copy of it. `GIFOS_HOST_PASSWORD` in the environment works too.
- A private camera's room password: `--room-password-file <file>` (or `GIFOS_ROOM_PASSWORD`). To stop someone from
  watching, put a new password in the file and restart the camera: it prints `Room password: changed`, and everyone who
  was in must type the new one. A restart with the same password disturbs nobody.
- An IP camera's password rides in its URL: put the URL in `GIFOS_RTSP_URL` (in the unit's environment file, mode
  600), never `--rtsp` on the command line.
- The seat's profile (its person key and the room's host key) lives in the `--state` folder; keep it private too.

Two seats may host the same room with the same host password (for example the camera and you on your phone): both
are its host.

## Private camera: run it

```bash
node node_modules/@gifos-app/agent/examples/security-camera.mjs porch \
  --host-password-file host-password.txt --room-password-file room-password.txt \
  --name "Porch (Sam's camera)" --state ./state
```

It prints the room's link; viewers open it and type the room password.

## An IP camera (RTSP)

Any network camera that streams H.264 over RTSP (most security cameras do) can be the picture instead of a camera
module. The SDK speaks RTSP itself (`rtspCamera`, no ffmpeg) and passes the camera's pictures on as they are: no decode,
no re-encode, so any small computer on the camera's network will do (on an x86 test box the bridge took about 1% of one
core and 55 MB of memory; the whole camera seat's memory is under Measured below).

```bash
GIFOS_RTSP_URL='rtsp://viewer:camera-password@192.168.1.64:554/stream1' \
  node node_modules/@gifos-app/agent/examples/security-camera.mjs driveway --host-password-file host-password.txt \
  --room-password-file room-password.txt --name "Driveway (Sam's camera)" --state ./state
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

## Keep it running

The example writes `<state>/health.json` every 5 seconds (`ok`, `joined`, `host`, `people`, `pictures`,
`lastPictureMsAgo`, `keyframeAsks`, `rejoins`, `cameraReopens`, `rssMb`, and `listing`, the gifos.tv address) and exits
non-zero when it cannot keep the camera on the air: the encoder stopped, no picture for 30 seconds, or it has not been
the room's host for two minutes.

GifOS releases need no restart. The seat's core follows the site by itself: when it must move to a new release (the
oldest release that can still meet rises past it, the meet floor) it comes back in the same room on the new signed core,
and the example opens the camera again there while the encoder keeps running (viewers see a short gap). A camera that is
on the air, or hosts on a paid plan or pass, is a meeting that must not be interrupted, so an ordinary release does not
move it on its own; the meet floor always does.

`examples/systemd` has a systemd USER unit for any number of cameras (`gifos-camera@<name>.service`), a watchdog
(`camera-watchdog.sh`, run every minute by `gifos-camera-watchdog@<name>.timer`) that restarts a camera whose
`health.json` is older than 60 seconds or says `ok: false` (a process that hangs is what systemd cannot see by itself).
For a camera named `shelf`:

```sh
cd ~/my-channel/node_modules/@gifos-app/agent/examples/systemd
mkdir -p ~/.config/systemd/user ~/.config/gifos-camera
cp gifos-camera@.service gifos-camera-watchdog@.service gifos-camera-watchdog@.timer ~/.config/systemd/user/
cp camera-watchdog.sh ~/.config/gifos-camera/
install -m 600 ~/my-channel/host-password.txt ~/.config/gifos-camera/shelf.host-password
$EDITOR ~/.config/gifos-camera/shelf.env
systemctl --user daemon-reload
systemctl --user enable --now gifos-camera@shelf.service gifos-camera-watchdog@shelf.timer
loginctl enable-linger "$USER"                  # keeps it running with nobody logged in
journalctl --user -u gifos-camera@shelf -f      # its log: the link, "Listed on gifos.tv: ...", any error
```

`shelf.env` holds no secret (the unit hands the camera `--host-password-file ~/.config/gifos-camera/shelf.host-password`;
the camera reads it itself, so there is one copy of the password, mode 600):

```ini
NODE=/home/sam/.local/node22/bin/node
GIFOS_AGENT=/home/sam/my-channel/node_modules/@gifos-app/agent
CAMERA_ROOM=my-shelf-cam
CAMERA_NAME=Shelf cam (Sam's camera)
CAMERA_ARGS=--cast --credentials /home/sam/my-channel/pass.gif --list "Shelf cam" --desc "A camera on a shelf." --size 640x360 --fps 15 --bitrate 800000
```

- `NODE` is an **absolute path** to Node 22 or later: a systemd unit does not get your login shell's PATH, so a bare
  `node` there can be the system's older one. `command -v node`, run where `node -v` says v22, gives the path. With a
  missing `NODE` the unit says so; with an old Node the camera says "This camera needs Node 22 or later" in the journal.
- `CAMERA_ARGS` is read as a shell reads it, so a quoted title stays one word. A private camera has
  `--room-password-file /home/sam/.config/gifos-camera/porch.room-password` there instead of `--cast ... --list ...`.
- An IP camera adds `GIFOS_RTSP_URL=rtsp://...` (then make `shelf.env` mode 600 too: the camera's password is in it);
  any other encoder goes in `CAMERA_ENCODER=-- <command ...>`.
- The camera's state folder is `~/.local/state/gifos-camera/<name>` (its profile: its person key and the room's host
  key), so it comes back as the same host of the same room and the same listing, and leaves the door password as it is.
- The unit allows 1.2 GB before it slows the camera and stops it at 1.5 GB: the explicit-content check's models take
  about 650 MB while loaded. Lower `MemoryHigh` and `MemoryMax` on a small board.
- To stop the channel: `systemctl --user disable --now gifos-camera@shelf.service gifos-camera-watchdog@shelf.timer`.
  The camera's goodbye sends gifos.tv its off-air note; the listing stays (not live) until you run once with
  `--unlist`.

## gifos.tv's list (read-only)

`https://gifos.tv/api/list` is what gifos.tv shows, as JSON, open to any origin and cached for a few seconds: `config`
(the site's addresses and the category list) and `listings`, each with `id` (`<room>.<verifier>`), `name` (the room),
`v` (the verifier), `title`, `desc`, `cat`, `tags`, `lang`, `thumb` (a picture at `https://thumbs.gifos.tv/<thumb>`
when set), `pw` (a password is needed), `kind` (`live`, `pre` for Prerecorded, `bot` for Bot host), `air` and `live`
(on the air, and its keep-alive is fresh), `n` (a coarse viewer count) and `featured`. `https://gifos.tv/api/l/<room>/<first
16 of the verifier>` is one listing. Use it to check your channel is live (`air` and `live` both true) or to build a
page of channels. Listing, changing and unlisting are signed orders from the room's host (the camera's `--list` and
`--unlist`, or Publish to GifOS.tv on a page); there is no other write.

## In your own program

```js
import { join, h264Process, pipeCamera } from '@gifos-app/agent';
const meet = await join('https://gifos.app/cast#room=my-shelf-cam', {
  name: "Shelf cam (Sam's camera)", core: true, camera: 'h264', hostPassword, credentials: 'pass.gif', voice: false,
});
const feed = await pipeCamera(meet, h264Process('rpicam-vid', ['-t', '0', '-n', '--codec', 'h264', '--inline', '--intra', '15', '-o', '-']));
const { url } = await meet.tv.list({ title: 'Shelf cam', desc: 'A camera on a shelf.', category: 'chat' });
```

`meet.tv.list(f)` lists the room this seat hosts (the same listing order as Publish to GifOS.tv on a page; the seat's
core keeps it live while it hosts), `meet.tv.unlist()` takes it off, `meet.tv.state()` reads it. `listed: '<url>'` at
join keeps a listing made on a page live instead. `meet.video.out.open({ codec: 'h264' })` is the lower level:
`write(accessUnit, captureMs)` per picture, and `onKeyframe(fn)` when a viewer asks for a keyframe (ask your encoder
for one if it can).
