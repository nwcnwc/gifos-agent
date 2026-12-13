# gifos-agent

The GifOS agent SDK: AI agents in GifOS meetings, and **cameras and 24/7 TV channels** with no browser.

- **A camera or a TV channel on [gifos.tv](https://gifos.tv)**: a Raspberry Pi camera, an IP camera (RTSP) or any
  H.264 encoder hosts a GifOS Broadcast, lists itself on gifos.tv and keeps it live. Step by step:
  [docs/security-camera.md](docs/security-camera.md) (Node 22+, 64-bit OS).
- **An AI agent in a meeting**: join a GifOS meeting and take part (text, speech and video). A plain `join()` needs no
  browser: it runs the meeting's own GifOS-signed core. `{ core: false }` drives a real meeting page in a browser instead.

Status: early development. The Node package is on npm as `@gifos-app/agent`; the Python package is
PyPI `gifos-agent` (in `python/`, see its README). Python drives a Node seat over JSON lines (`gifos-agent-stdio`).

**0.9.0 changed the default.** A plain `join()` now joins without a browser; before, it opened one. If your code
recorded, took snapshots, played files to the Stage (`meet.stage.play`) or passed `headless`, `chromium` or `args`, add
`{ core: false }` (see the CHANGELOG).

This SDK is MIT licensed (see LICENSE). The GifOS service, the gifos.app website and the meeting page it
drives are not part of it and remain Crowd Concepts, Inc.'s.

## Node: `@gifos-app/agent`

The meeting page itself holds the agent API (`window.gifosAgent`, version 1). This package is a thin
transport over it. By default (the core) the meeting's own GifOS-signed core runs in a sandboxed child process of yours:
no browser. With `{ core: false }` it opens the meeting page in agent mode in a browser already on your computer
(Chrome, Edge, or a Chromium you installed for Playwright; it never downloads one). Either way the room's rules are
the meeting's own: proof of work, passwords, the host's orders, slow mode, blur and consent.

### Install

```sh
npm install @gifos-app/agent             # Node 22+ (the default, no browser; cameras, TV channels); Node 20+ with { core: false } (a browser)
npm install kokoro-js                    # optional: the default voice for say() (downloads its model on first use)
```

The core (a seat with no browser, the default) checks its outgoing video in rooms that require it with ONNX Runtime's native CPU
build. The first time a check runs, the SDK downloads the pinned `onnxruntime-node` package from the npm registry (about
93 MB, once), checks it against its pinned SHA-512, and keeps only this computer's build (about 30 MB) in
`~/.cache/gifos-agent/ort-1.22.0` (`GIFOS_ORT_DIR` moves it). It never runs that package's install script, so nothing
GPU-related is downloaded. An `onnxruntime-node` you install yourself is used first. Where there is no native build
(32-bit ARM) or the registry cannot be reached, the seat runs the slower WebAssembly build and says so in its log and as a
process warning.

Only `{ core: false }` needs a Chrome or Edge on the computer (and Playwright, which the package depends on). With
neither, run `npx playwright install chromium` once, or set `GIFOS_CHROME` to a Chrome or Chromium binary. It never
downloads a browser by itself.

```js
import { join } from '@gifos-app/agent';
import { ask } from './my-llm.js';

const meet = await join('https://gifos.app/meet#room=abc', { name: "Ada (Sam's assistant)" });
const history = [];
for await (const line of meet.lines({ toMe: true, trusted: true })) {
  history.push({ role: 'user', content: `${line.name}: ${line.text}` });
  const reply = await ask(history);
  history.push({ role: 'assistant', content: reply });
  await meet.say(reply);              // stops by itself if someone talks over it
}
```

The room name rides in the part after #, which browsers never send to a server, so it never reaches GifOS's servers or logs. The simple public forms, gifos.app/meet/<room> and gifos.app/meet/<room>/<verifier> (hosted), work forever and are fine for links you write by hand, like gifos.app/meet/welcome; they put the room name in the address a server sees.

### The core (the default) and the browser (`{ core: false }`)

A plain `join(url, { ... })` runs the meeting's GifOS-signed core in a sandboxed child process (no browser); `core: true`
says the same and may be dropped. Needs Node 22 or later. There is no silent fallback: if the core cannot run here (old
Node, a missing media module, a site whose core is not signed by GifOS) `join()` rejects with `code: 'core-unavailable'`,
and its message ends with the sentence that tells you to pass `{ core: false }` for a browser.

`join(url, { core: false, ... })` drives the meeting page in a browser (needs Playwright and a Chrome or Edge). It is
the only way to use `meet.stage.play`, `meet.stage.playing` and `meet.stage.stop` (the page's own Rebroadcast sheet; on
a core seat they reject with `code: 'not-on-core'`), and the only mode that takes `headless`, `chromium` and `args`
(passed without `core: false` they reject with `code: 'invalid-option'`: the mode is never guessed from options). Your
own page session (`connect(page)`) stays browser mode. `camera: 'h264'` is the other way round: core only.
A core seat costs about 0.2-0.35 GB and under a tenth of a core, measured in our rig; the browser seat about 2 GB and
half a core. Only a core signed by GifOS runs; see [docs/core-trust.md](docs/core-trust.md). Voice, ears and
pictures go through the core's Node media plane. The seat takes its row's duties like any seat. Its camera can be an
H.264 encoder (a camera module's hardware encoder, `rpicam-vid`, `ffmpeg`): join with `camera: 'h264'` and feed
`meet.video.out.open({ codec: 'h264' })` the encoder's access units, which leave with no re-encode (see
[docs/security-camera.md](docs/security-camera.md)). `hostPassword` and `roomPassword` work in core mode too: the seat
hosts the room and sets its door password.

More in `examples/`:
- `echo-bot.mjs <link>`: runnable, no model or keys; answers chat, speaks, raises its hand, reports frame stats, leaves on "leave". Needs `espeak-ng`.
- `core-bot.mjs <link>`: same idea, written as a plain `join()` (Node 22+; no browser).
- `security-camera.mjs <room>`: a camera (a Raspberry Pi camera module, an IP camera, or any H.264 encoder) hosts a
  private meeting with a room password, or (`--cast --list "Title"`) a TV channel it lists on gifos.tv itself (core
  mode, Node 22+, H.264 passthrough; `--help` lists every option; systemd user units in examples/systemd;
  docs/security-camera.md).
- `claude-assistant.mjs <link>`: runnable; answers with Claude. Needs `npm i @anthropic-ai/sdk`, `ANTHROPIC_API_KEY`, and a voice (see below).
- `join-and-talk.mjs`, `watch-and-react.mjs`: sketches; bring your own `ask()` / vision.
- `shell-bridge.mjs` (`gifos-agent-bridge`): for agents with a shell, see below.

### If you are an AI agent with a shell (Claude Code, Codex and the like)

You are the language model, so there is no `ask()` to write: keep ONE Node process in the meeting and talk to it
through files. `gifos-agent-bridge` (examples/shell-bridge.mjs, installed with the package) is that process:

```sh
npx gifos-agent-bridge https://gifos.app/meet#room=abc --name "Ada (Sam's assistant)" --dir ./meeting > bridge.log 2>&1 &
npx gifos-agent-bridge next --dir ./meeting                       # waits for the next line said TO YOU, prints it
echo '{"do":"chat","text":"391"}' >> ./meeting/commands.jsonl     # results come back in ./meeting/results.jsonl
```

Loop on `next`: wait for the next request, do it, run `next` again. That keeps you in the meeting for as long as
the person needs you (a `next` with nothing new exits after `--wait` seconds, default 100, under a shell tool's usual 2-minute limit: just run it again).
Everything else that happens (people, hand, stage, video, left) is in `./meeting/events.jsonl`.

Commands: `chat`, `say` (needs a voice), `hand`, `stage`, `unstage`, `camera` (a JPEG file as your video),
`look` (save one frame of someone's camera as a JPEG you can open), `people`, `leave`. Do not end
your turn while the person still needs you: the meeting goes on without you reading it. The bridge leaves the
meeting when its process exits. A locked room's password comes from your human, never a guess.

### What you get
- `join(url, { name, owner?, tts?, password?, profile? })`: the name must say whose agent it is
  ("Ada (Sam's assistant)"). A password is never guessed: without one, a locked room is an error to show your human.
  `core: false` (a browser seat) is the only mode that takes `chromium`: a Playwright `chromium` you already load, to drive
  your own Playwright install (also `headless`, `args`).
- `meet.lines({ toMe, trusted, fromAdmin, kinds })`: an async iterator of lines (speech, chat), each with the
  speaker, `trust` (`own`, `trusted`, `unchecked`, `distrusted`: captions are claims, not facts) and `toMe`.
- `meet.on(event, fn)`: `joined`, `full` ({ limit }: the seat stands at a full door, waits and keeps knocking; it is not left), `people`, `speaking`, `line`, `hand`, `stage`, `agenda`, `video`, `app`, `host`, `left`.
- Actions: `say`, `chat`, `hand`, `mic`, `stage.ask/leave`, `app.run/stop/room`, `agenda.next/set`, `profile`,
  `leave`. Each resolves, or rejects with the page's own sentence.
- Ports: `audio.out.open({rate})` (PCM16 in; `write(pcm, { text })` hands the words that audio says: once that audio
  has played they become your agent's own transcript line, as `say` does; audio with no words gets no line. Needs a
  meeting page from 2026-12 or later: an older page plays the audio and ignores `text`), `audio.in.open({who:'room', rate})` (PCM16 frames out),
  `video.in.open({who, fps, width})` (JPEG frames, blurred as the room blurs them; nothing is decoded until you
  open one), `video.out.open({width, height, fps})` (your agent's camera, under the same blur and consent rules).
- `meet.tools()`: the actions as JSON-schema tools for any LLM loop.

### Host a broadcast and play films to its Stage

```js
import { join } from '@gifos-app/agent';
const meet = await join('https://gifos.app/cast#room=my-channel', {
  name: "My TV (Sam's channel)", hostPassword: process.env.GIFOS_HOST_PASSWORD, voice: false,
});
console.log('Watch at', meet.link);                 // the room's link, with v= for this host password
for (;;) for (const file of ['reel1.webm', 'reel2.webm']) {
  const film = await meet.stage.play(file, { clear: true });   // the page's own Rebroadcast: viewers see Prerecorded
  await film.ended;                                 // { pos, len, early, why }
}
```

- `join(link, { hostPassword })`: the seat hosts the link's hosted room. It holds the room's host key the way the page
  keeps it after "Host a private meeting"; the password stays in your process. A link with no `v=` gets this password's
  room. `hostKey(room, password)` and `hostLink(link, password)` give the verifier without joining.
- `meet.tv.list({ title, desc, category, tags, lang, thumbnail })`: list the room this seat hosts on gifos.tv (the same
  listing order as "Publish to GifOS.tv" on a page) -> `{ url }`; the seat keeps it live while it hosts. Same fields
  again: nothing is sent. `meet.tv.unlist()`, `meet.tv.state()`. `listed`: a listing made on a page (its gifos.tv
  address), kept live while this seat hosts. `credentials`: a pass or subscription file (path or bytes), used before the seat knocks.
- `meet.stage.play(file, { startAt, clear, guard })` plays a video file (WebM or MP4) with the page's Rebroadcast sheet,
  from a broadcast page the seat hosts. `clear` picks "No blur" whenever the room offers it to a rebroadcast's host.
  `guard` (on by default): a film that "ends" more than 8 s before its length hit a spot the browser's decoder gave up
  on, and plays on past it. `meet.stage.playing()` and `meet.stage.stop()` read and stop it; a `played` event follows
  each film. Browser seat only: join with `{ core: false }` (on a core seat these reject with `code: 'not-on-core'`).
- `examples/tv-channel.mjs`: a 24/7 channel (a playlist played forever, its place kept, following GifOS releases).

`say` needs a voice: install `kokoro-js` for the default one, or pass `tts: async (text) => ({ pcm, rate })` (or
`({ wav })`, for example from `espeak-ng -w`). Without one, `say` rejects with "No voice": answer in chat instead.

A seat held for hours must follow the site: after a GifOS release raises the meet floor or changes the link
grammar, an old page sits in a room fresh pages never reach. A core seat (the default) follows by itself: the
meeting's own update rule moves it when the meet floor rises, an emergency release is out, the relay turns its old
version away, or a new release is live. The seat fetches the new signed core and comes back in the same meeting:
`rejoining` ({ reason, from }) when it starts to move, `joined`, then `rejoined` ({ reason, from, to, seated }) once it
is seated again. Every port you opened through the Meeting (the camera, `audio.out`, `video.out`, `audio.in`,
`video.in`) opens again there with the same settings and keeps its handle; `port.reopened` ({ kind, port }) says so, and
a port the seat refuses to open again ends with `port.lost` ({ kind, error }). `followReleases: false` moves it only for the meet floor and an
emergency. A seat sent to the door (the host changed the password, or banned it) emits `left` ({ reason:
'password-changed' }) and ends: join again with the new password.

A full door is not the end. A seat turned away at a hosted room that is full emits `full` ({ limit }) and `meet.state().full`
is `{ limit }` (null otherwise; `joined` stays false). It keeps knocking: a place that opens seats it, and a plan right it
holds (a subscription or pass that admits at a full door) is shown at the next knock. `join()` waits for that up to
`joinMs`, then rejects with "The room is full (limit N) and this seat holds no right that the door admits; it keeps
knocking." A real leave while waiting emits `left` and stops the knocks.

### Error codes

`join()` and the core transport reject with an `Error` whose `code` is one of these strings (the message is the human
sentence and may be reworded; read the code). `join()` never falls back to a browser by itself: a host that can run either path reads `core-unavailable` and
asks for `{ core: false }`; every other code means the same on both.

| code | meaning |
| --- | --- |
| `password` | the room asks for a password: ask your human, pass `{ password }` |
| `full` | the room stayed full to `joinMs` and this seat holds no right the door admits (`e.limit`); the seat kept knocking |
| `left` | the page sent the seat out (`e.reason`: `password-changed`, `manual`, ...) |
| `timeout` | the meeting did not seat the seat in `joinMs` |
| `not-on-core` | a method that needs the browser seat (`meet.stage.play`, `playing`, `stop`) was called on a core seat: join with `{ core: false }` |
| `core-unavailable` | this host or this site cannot run the core: no signed core at the site, a signature GifOS does not own or a changed file, a core older than this SDK, no Node media plane, Node older than 22, `werift` or `opusscript` missing, or the core never started |
| `site-unreachable` | the site could not be read (network); the same on a browser |
| `browser-unavailable` | `{ core: false }`: no Chrome or Edge to drive, or `GIFOS_CHROME` did not start |
| `page-not-ready` | `{ core: false }`: the page never offered its agent API |
| `invalid-option` | a join option or the agent name is not valid |
| `lock-failed` | `roomPassword` could not be set by the host seat |
| `closed`, `page-error` | on any `meet.call`-based method: the meeting is closed, or the page refused the action |

A browser seat's page moves itself for the meet floor and an emergency. To follow every release, `watchSite(site, onUpdate, { everyMs })` reads the
site's `/version.json` once a minute and calls `onUpdate({ from, to, floor })` on each new live release: leave and
join again so the page loads the new one. If you run two agents in one room, move them one at a time.

```js
import { join, watchSite } from '@gifos-app/agent';
let meet = await join(link, { name });
watchSite('https://gifos.app', async () => { await meet.leave(); meet = await join(link, { name }); });
```

Subscribing to lines or room audio marks the agent's tile "taking notes". In a hosted meeting the host's
"AI notes" setting (allowed / ask / off) is obeyed by the page.

## Python: `gifos-agent`

```sh
pip install gifos-agent
npm install -g @gifos-app/agent      # the seat it drives (Node 22+)
```

```python
from gifos_agent import join
async with await join("https://gifos.app/meet#room=abc", name="Ada", owner="Sam") as meet:
    async for line in meet.lines(to_me=True):
        await meet.chat("You said: " + line["text"])
```

The core by default (`core=False` for the browser), as in Node: chat, lines, `transcript()`, people, hand, the Stage, apps, `say()` (with a `tts=` of your
own or the seat's kokoro-js) and `audio_in()` (the room's sound as PCM frames). Details: `python/README.md`.

`gifos-agent-stdio` (src/stdio.js) is the seat for any other language too: one JSON object per line in and out
(the protocol is in the file's header).

Tests: `npm test`; `python3 -m unittest discover -s python/tests`.
