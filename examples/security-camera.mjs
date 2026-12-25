#!/usr/bin/env node
// A camera on GifOS with no browser: a small computer with a camera (a Raspberry Pi camera module, an IP camera over
// RTSP, or any H.264 encoder) hosts a room and shows its camera there, with no re-encode on the way. Two ways:
//   - a PRIVATE camera (a security camera): a hosted meeting with a room password; viewers type it and see it clear.
//   - a camera CHANNEL (--cast): a broadcast on the Stage anyone with the link can watch, listed on gifos.tv with --list.
// Full guide: docs/security-camera.md (https://github.com/nwcnwc/gifos-agent/blob/main/docs/security-camera.md).
// Run with --help for every option.
import fs from 'node:fs';
import path from 'node:path';
import { join, h264File, h264Process, pipeCamera, rtspCamera } from '../src/index.js';   // in your own project: from '@gifos-app/agent'

const HELP = `A GifOS camera or TV channel with no browser. Needs Node 22 or later.

  node security-camera.mjs <room> --host-password-file <file> [options] [-- <encoder ...>]

The room and who sees it:
  <room>                     the room's name (1 to 64 characters, no / or &); with the host password it is your room
  --host-password-file F     the host password, from a file (chmod 600; or GIFOS_HOST_PASSWORD). The camera
                             becomes the room's host.
  --room-password-file F     a PRIVATE camera: the room password viewers type (or GIFOS_ROOM_PASSWORD)
  --cast                     a CHANNEL instead: a broadcast on the Stage, no room password
  --credentials pass.gif     a plan's subscription file or a pass: with "clear Stage" viewers can see the camera clear
  --name "Porch (Sam's camera)"   the camera's name on its tile. It MUST end with whose it is in parentheses;
                             or give --name Porch --owner Sam. At most 40 characters. This is the seat's name in the
                             room, not the gifos.tv title (that is --list).

gifos.tv (with --cast):
  --list "Title"             list the channel on gifos.tv and keep it live while the camera runs; prints the address.
                             Run again with the same flags: nothing new is sent. Change one: the listing is updated.
  --desc "..." --category chat --tags a,b,c --lang en   what gifos.tv shows (categories: talk music gaming faith family
                             education news sports tech art business film chat)
  --no-thumbnail             the standard picture instead of a still of the camera
  --unlist                   take the listing off gifos.tv and exit (no camera is opened)
  --listed https://gifos.tv/...   keep a listing made on a page (Publish to GifOS.tv) live instead of --list

The camera (default: the Raspberry Pi camera module, picked by the board):
  --camera pi                hardware H.264 (Pi 4, Pi 3, Pi Zero 2 W): rpicam-vid --codec h264 --inline
  --camera pi5               a Pi 5 (no H.264 encoder): rpicam-vid --codec yuv420 into ffmpeg libx264
                             (ultrafast, zerolatency, baseline, no B-frames, repeat-headers). Needs ffmpeg.
  --size 1280x720 --fps 15 --bitrate 1200000   picture size, rate and bits per second (one keyframe a second)
  --rotate 180 | --hflip | --vflip              a camera mounted upside down or mirrored
  --rtsp rtsp://user:pass@cam/path   an IP camera (H.264), passed on as it is; better: GIFOS_RTSP_URL (keeps the
                             camera's password out of the process list). [--rtsp-transport tcp|udp|auto] [--rtsp-audio]
  --file test.h264 [--fps 15]   play a raw H.264 file (a test)
  -- <encoder ...>           any program writing Annex B H.264 to stdout (baseline, no B-frames, parameter sets
                             before every keyframe, a keyframe every second)

Running it:
  --state DIR                its profile (person key, host key, listing) and health.json (default ./state)
  --site https://gifos.app   [--core-key <base64>] a site of your own, its core signed with your key

It writes <state>/health.json every 5 s and exits non-zero when it cannot keep the camera on the air (the encoder
stopped, no picture for 30 s, not the room's host for two minutes): run it under systemd (examples/systemd).
GifOS releases need no restart: the seat follows the site by itself.`;

const argv = process.argv.slice(2);
const dd = argv.indexOf('--');
const own = dd >= 0 ? argv.slice(0, dd) : argv;
const opt = (k, d) => { const i = own.indexOf('--' + k); return i >= 0 ? own[i + 1] : d; };
if (own.includes('--help') || own.includes('-h')) { console.log(HELP); process.exit(0); }
// Core mode runs the meeting's core in Node's permission-model sandbox: Node 22 or later. Said first, before anything
// else, because under systemd the PATH is not your login shell's (give the unit an absolute path to Node 22).
if (+process.versions.node.split('.')[0] < 22) {
  console.error('This camera needs Node 22 or later; this is Node ' + process.versions.node + ' (' + process.execPath + ').\n' +
    'Install Node 22 and run it by its absolute path (`command -v node` in the shell where `node -v` says v22), also in a systemd unit.');
  process.exit(2);
}
// A secret from a file (mode 600), so it is never on a command line or copied into an environment file; else the environment.
const secret = (flag, env) => {
  const f = opt(flag);
  if (!f) return process.env[env] || '';
  try { return fs.readFileSync(f, 'utf8').trim(); } catch (e) { console.error('Cannot read --' + flag + ' ' + f + ': ' + e.message); process.exit(2); }
};
const room = own[0];
const hostPassword = secret('host-password-file', 'GIFOS_HOST_PASSWORD');
const roomPassword = secret('room-password-file', 'GIFOS_ROOM_PASSWORD');
const cast = own.includes('--cast');
if ((opt('list') || own.includes('--unlist')) && !cast) { console.error('--list and --unlist are for a channel: add --cast.'); process.exit(2); }
if (!room || room.startsWith('--') || !hostPassword || (!roomPassword && !cast)) {
  console.error((!room || room.startsWith('--') ? 'Give the room name first.' : !hostPassword ? 'Give the host password: --host-password-file <file> (or GIFOS_HOST_PASSWORD).' :
    'A private camera needs a room password (--room-password-file <file> or GIFOS_ROOM_PASSWORD); a channel needs --cast.') + '\n\n' + HELP);
  process.exit(2);
}
const SITE = opt('site', 'https://gifos.app').replace(/\/+$/, '');
const STATE = path.resolve(opt('state', 'state'));
// The seat's name (its tile on the Stage) must say whose it is: "Porch (Sam's camera)". --owner Sam adds that part.
const NAME = (() => {
  const n = String(opt('name', 'Camera')).trim(), o = String(opt('owner', '')).trim();
  if (/\([^()]*\S[^()]*\)\s*$/.test(n)) return n;
  if (o) return n + ' (' + o + '\u2019s camera)';
  if (!opt('name')) return 'Camera (a GifOS camera)';
  console.error('--name must say whose camera it is, such as --name "' + n + ' (Sam\'s camera)", or add --owner Sam.');
  process.exit(2);
})();
fs.mkdirSync(STATE, { recursive: true, mode: 0o700 });   // its profile holds the room's host key: the owner's alone
fs.chmodSync(STATE, 0o700);
const log = (ev, o) => console.log(JSON.stringify({ t: new Date().toISOString(), ev, ...o }));
const writeJson = (f, o) => { fs.writeFileSync(f + '.tmp', JSON.stringify(o), { mode: 0o600 }); fs.renameSync(f + '.tmp', f); };
const fail = (m) => { log('fatal', { m }); writeJson(path.join(STATE, 'health.json'), { t: Date.now(), ok: false, why: m }); process.exit(1); };

// The built-in Raspberry Pi camera lines (--camera pi | pi5; picked by the board when not given). A Pi 4, 3 or Zero 2 W
// encodes H.264 in hardware; a Pi 5 has no H.264 encoder, so rpicam-vid hands raw pictures to ffmpeg's libx264
// (ultrafast, zerolatency, baseline, no B-frames, the parameter sets before every keyframe).
const piModel = (() => { try { return fs.readFileSync('/proc/device-tree/model', 'utf8'); } catch (e) { return ''; } })();
const CAMERA = opt('camera', /Raspberry Pi 5/.test(piModel) ? 'pi5' : 'pi');
const [W, H] = String(opt('size', '1280x720')).split('x').map(Number);
const FPS = +opt('fps', 15), BPS = +opt('bitrate', 1200000);
const ROT = String(opt('rotate', '0'));
if (!['0', '180'].includes(ROT)) { console.error('--rotate is 0 or 180 (the camera turns pictures only by 180; mount it so).'); process.exit(2); }
const flips = [...(ROT === '180' || own.includes('--hflip') ? ['--hflip'] : []), ...(ROT === '180' || own.includes('--vflip') ? ['--vflip'] : [])];
// A Pi 5 turns the picture in ffmpeg, not with the sensor's flips: libcamera clears a sensor's flips whenever ANY process
// starts it up (a second rpicam-vid, rpicam-hello --list-cameras, a thumbnail rpicam-still), even one that never gets
// the busy camera, and a running channel then shows upside down with its colours off until it restarts. A Pi 4's
// hardware encoder has no filter step, so it keeps the sensor flips (and the docs' warning).
const vf = flips.map((f) => f.slice(2)).join(',');
if (ROT === '180' && (own.includes('--hflip') || own.includes('--vflip'))) { console.error('--rotate 180 already flips both ways; give it alone.'); process.exit(2); }
if (!(W > 0 && H > 0 && FPS > 0 && BPS > 0)) { console.error('--size is WxH (1280x720), --fps and --bitrate numbers.'); process.exit(2); }
const PI4 = ['rpicam-vid', '-t', '0', '-n', ...flips, '--codec', 'h264', '--inline', '--intra', String(FPS), '--profile', 'baseline',
  '--level', '4', '--width', String(W), '--height', String(H), '--framerate', String(FPS), '-b', String(BPS), '-o', '-'];
const PI5 = ['sh', '-c', 'rpicam-vid -t 0 -n' + ` --width ${W} --height ${H} --framerate ${FPS} --codec yuv420 -o - 2>/dev/null` +
  ` | ffmpeg -loglevel error -f rawvideo -pix_fmt yuv420p -s ${W}x${H} -r ${FPS} -i -${vf ? ' -vf ' + vf : ''} -c:v libx264 -preset ultrafast -tune zerolatency` +
  ` -profile:v baseline -bf 0 -g ${FPS} -b:v ${Math.round(BPS / 1000)}k -maxrate ${Math.round(BPS / 1000)}k -bufsize ${Math.round(BPS / 1000)}k -x264-params repeat-headers=1 -f h264 -`];
if (!['pi', 'pi5'].includes(CAMERA)) { console.error('--camera is pi (hardware H.264: Pi 4, 3, Zero 2 W) or pi5 (software H.264).'); process.exit(2); }
const ENCODER = dd >= 0 ? argv.slice(dd + 1) : CAMERA === 'pi5' ? PI5 : PI4;
const RTSP = opt('rtsp', process.env.GIFOS_RTSP_URL || '');
const FIRST_PICTURE_MS = 30000;   // an encoder pipe that sends no picture this long has stopped (also the wait to list)
let stopping = false;   // our own stop (SIGTERM from the supervisor): its leave and the source's end are no failure
const joinRoom = () => join(SITE + (cast ? '/cast' : '/meet') + '#room=' + encodeURIComponent(room), {
  name: NAME,
  core: true,                 // no browser: the meeting's own signed core runs in this process tree
  camera: 'h264',             // the seat's camera is the encoder's H.264
  hostPassword,               // this seat hosts the room
  roomPassword: roomPassword || undefined,   // and sets its door password (a private camera)
  credentials: opt('credentials') ? path.resolve(opt('credentials')) : undefined,   // a plan or pass: a clear Stage on a channel
  listed: opt('listed'),      // keep a listing made on a page live while it hosts
  relay: opt('relay'),        // another relay (tests only)
  coreKeys: opt('core-key') ? [opt('core-key')] : undefined,   // your own site's core signing key (a site of your own)
  voice: false,
  profile: path.join(STATE, 'profile'),
});

if (own.includes('--unlist')) {
  // one errand, no camera: join as the room's host, take the listing off gifos.tv, leave
  const meet = await joinRoom();
  let code = 0;
  try { await meet.tv.unlist(); console.log('No longer listed on gifos.tv.'); } catch (e) { console.error(e.message); code = 1; }
  await meet.leave().catch(() => {});
  process.exit(code);
}

// an RTSP camera reconnects on its own (backoff 1..30 s) and only ends when stopped or when it sends no H.264
const source = RTSP ? rtspCamera(RTSP, { transport: opt('rtsp-transport', 'tcp'), audio: own.includes('--rtsp-audio'), log: (m) => log('rtsp', { m }) })
  : opt('file') ? h264File(path.resolve(opt('file')), { fps: +opt('fps', 15) }) : h264Process(ENCODER[0], ENCODER.slice(1), { onStderr: () => {} });
source.on('exit', (x) => { if (!stopping) fail('the camera source stopped: ' + JSON.stringify(x)); });

const meet = await joinRoom();
log('joined', { link: meet.link });
console.log('The room: ' + meet.link);
if (roomPassword) {
  log('room-password', { is: meet.roomLock });
  console.log('Room password: ' + (meet.roomLock === 'changed' ? 'changed. Everyone who was in must type the new one.' : meet.roomLock === 'set' ? 'set.' : 'unchanged.'));
}
if (opt('listed')) console.log('Keeping the gifos.tv listing live: ' + opt('listed'));
const feed = await pipeCamera(meet, source);   // No blur: the camera consents to clear video
log('camera', { on: true });
let listing = null;
if (opt('list')) {
  // gifos.tv: the seat lists the room itself (the same listing order as "Publish to GifOS.tv" on a page), with a still of
  // its own picture as the thumbnail. It waits (within the 30 s a camera gets for its first picture) until it hosts and
  // the Stage shows the camera clear: a still is never taken of a picture viewers see blurred. Run again with the same
  // flags and nothing new is sent; change one and the listing is updated.
  const t0 = Date.now();
  const noThumb = own.includes('--no-thumbnail');
  const f = { title: opt('list'), desc: opt('desc', ''), category: opt('category', 'chat'), lang: opt('lang', 'en'),
    tags: opt('tags') ? opt('tags').split(',').map((x) => x.trim()).filter(Boolean) : [], thumbnail: noThumb ? 'none' : 'auto' };
  for (;;) {
    const st = await meet.state().catch(() => null);
    const seated = !!(st && st.joined && st.me && st.me.admin);
    const clear = noThumb || !!(feed.stats().aus && st && st.me && st.me.blur && st.me.blur.level === 0);
    const late = Date.now() - t0 > FIRST_PICTURE_MS;   // listed anyway (blurred or held: the core says why it has no thumbnail)
    if (seated && (clear || late)) {
      try {
        listing = await meet.tv.list(f);
        console.log('Listed on gifos.tv: ' + listing.url + (listing.unchanged ? ' (as before)' : '') + (listing.thumbNote ? ' (' + listing.thumbNote + ')' : ''));
        log('listed', { url: listing.url, unchanged: !!listing.unchanged, thumbNote: listing.thumbNote });
      } catch (e) { log('listing', { error: e.message }); console.error(e.message); }   // the camera stays on the air either way
      break;
    }
    if (late && !seated) { log('listing', { error: 'not the room\'s host yet' }); console.error('Not listed: this camera is not the room\'s host yet.'); break; }
    await new Promise((r) => setTimeout(r, 500));
  }
}
if (RTSP && own.includes('--rtsp-audio')) {          // the camera's G.711 sound on the seat's voice (8 kHz, sent in 100 ms pieces)
  const out = await meet.audio.out.open({ rate: 8000 });
  let pend = [], n = 0;
  source.on('audio', ({ pcm }) => {
    pend.push(pcm); n += pcm.length;
    if (n < 800) return;
    const all = new Int16Array(n); let o = 0;
    for (const p of pend) { all.set(p, o); o += p.length; }
    pend = []; n = 0;
    out.write(all).catch(() => {});
  });
}

let rejoins = 0;
// a new release: same room, new core. The Meeting opens the camera again there once the seat is seated; the encoder runs on.
meet.on('rejoined', (d) => { rejoins++; log('rejoined', d || {}); });
meet.on('port.reopened', (d) => { if (d && d.kind === 'camera') log('camera', { on: true, reopened: true }); });
meet.on('port.lost', (d) => { if (d && d.kind === 'camera') fail('the camera could not be opened again: ' + (d.error || '')); });
meet.on('left', (d) => { if (!stopping) fail('left the meeting: ' + JSON.stringify(d || {})); });

let hostedAt = Date.now();
const OFF_AIR_MS = 120000;   // the camera off the air this long (a rejoin that never got it back): exit, the supervisor starts afresh
setInterval(async () => {
  const st = await meet.state().catch(() => null);
  const f = feed.stats();
  if (st && st.joined && st.me && st.me.admin) hostedAt = Date.now();
  const health = { t: Date.now(), ok: true, joined: !!(st && st.joined), host: !!(st && st.me && st.me.admin), people: st && st.people ? st.people.length : 0, pictures: f.aus, sent: f.sent, live: f.live, bytes: f.bytes, keyframeAsks: f.asks, lastPictureMsAgo: f.lastAuAt ? Date.now() - f.lastAuAt : null, lastSentMsAgo: f.lastSentAt ? Date.now() - f.lastSentAt : null, rejoins, cameraReopens: f.reopens, rssMb: Math.round(process.memoryUsage().rss / 1048576) };
  if (listing) health.listing = listing.url;
  if (source.stats) { health.rtsp = source.stats(); if (health.rtsp.problem) health.problem = health.rtsp.problem; }   // e.g. B-frames, a refused password
  writeJson(path.join(STATE, 'health.json'), health);
  if (Date.now() - hostedAt > 120000) fail('not hosting the room');
  // an RTSP camera that reboots is waited for (the source reconnects): 5 min; an encoder pipe: 30 s
  const noPicMs = RTSP ? 300000 : FIRST_PICTURE_MS;
  if (Date.now() - (f.lastAuAt || f.startedAt) > noPicMs) fail('no picture from the camera for ' + noPicMs / 1000 + ' s');
  // pictures come from the source but none goes out: the camera is not on the air (health must never say ok then)
  if (f.lastAuAt && Date.now() - (f.lastSentAt || f.startedAt) > OFF_AIR_MS) fail('the camera has been off the air for ' + OFF_AIR_MS / 1000 + ' s');
}, 5000);

const bye = async () => { stopping = true; await feed.stop().catch(() => {}); await meet.leave().catch(() => {}); process.exit(0); };
process.on('SIGINT', bye);
process.on('SIGTERM', bye);
