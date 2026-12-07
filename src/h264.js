// H.264 camera sources for core mode (join({ core: true, camera: 'h264' })). The meeting's core puts each access unit
// on the wire as it is (no decode, no re-encode); these helpers only read an encoder's Annex B output and cut it into
// access units (one picture each).
//
//   accessUnits()                 -> { push(bytes) -> [au...], flush() -> [au...] }  for a byte stream (a pipe)
//   h264Process(cmd, args, o)     -> a source: runs an encoder (rpicam-vid, libcamera-vid, ffmpeg) that writes
//                                    Annex B H.264 to stdout
//   h264File(file, { fps, loop }) -> a source: plays a raw .h264 file at fps (a test pattern, a recording)
//   pipeCamera(meet, source, o)   -> { stats(), stop() }: opens the seat's H.264 camera and feeds it the source
//
// A source is { start(onAu), keyframe(), stop(), on('exit', fn) }: onAu(au, ms) gets each access unit and its capture
// time. keyframe() is called when a viewer asks for one: a file jumps to its next IDR at once; an encoder process
// cannot be asked through a pipe, so its keyframe interval (rpicam-vid --intra N) is the bound.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

const nalType = (b) => b & 0x1f;

// Annex B byte stream -> access units. A new access unit starts at an access unit delimiter, an SPS, a PPS or an SEI that
// follows a picture, or at a slice whose first_mb_in_slice is 0 (its first coded bit is 1). A unit is handed out when the
// next one starts (the stream cannot say sooner that a picture ended), so a live pipe adds one picture of delay.
export function accessUnits() {
  let buf = Buffer.alloc(0);
  let cur = [];          // NAL units (with their start codes) of the access unit being built
  let curHasVcl = false;
  const out = [];
  const startsAu = (nal) => {
    const t = nalType(nal[0]);
    if (t === 9 || t === 7 || t === 8 || t === 6 || (t >= 14 && t <= 18)) return curHasVcl;
    if (t === 1 || t === 5) return curHasVcl && nal.length > 1 && (nal[1] & 0x80) !== 0;
    return false;
  };
  const addNal = (withSc, nal) => {
    if (!nal.length) return;
    if (startsAu(nal)) { out.push(Buffer.concat(cur)); cur = []; curHasVcl = false; }
    cur.push(withSc);
    const t = nalType(nal[0]);
    if (t === 1 || t === 5) curHasVcl = true;
  };
  // start code positions in buf
  const scan = (final) => {
    let i = 0, start = -1, scLen = 0;
    const n = buf.length;
    let consumed = 0;
    while (i + 2 < n) {
      if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
        const four = i > 0 && buf[i - 1] === 0;
        const at = four ? i - 1 : i;
        if (start >= 0) { addNal(buf.subarray(start - scLen, at), buf.subarray(start, at)); consumed = at; }
        else consumed = at;
        scLen = four ? 4 : 3; start = i + 3; i += 3;
        continue;
      }
      i++;
    }
    if (final && start >= 0 && start < n) { addNal(buf.subarray(start - scLen, n), buf.subarray(start, n)); consumed = n; }
    buf = Buffer.from(buf.subarray(consumed));
  };
  return {
    push(chunk) { buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk); scan(false); return out.splice(0); },
    flush() { scan(true); if (cur.length && curHasVcl) out.push(Buffer.concat(cur)); cur = []; curHasVcl = false; return out.splice(0); },
  };
}

const isIdr = (au) => {
  for (let i = 0; i + 3 < au.length; i++) if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1 && nalType(au[i + 3]) === 5) return true;
  return false;
};

// An encoder process writing Annex B to stdout. o: { env, onStderr }
export function h264Process(cmd, args = [], o = {}) {
  const ev = new EventEmitter();
  let child = null;
  return Object.assign(ev, {
    start(onAu) {
      const cut = accessUnits();
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: o.env || process.env });
      child.stdout.on('data', (d) => { const now = Date.now(); for (const au of cut.push(d)) onAu(au, now); });
      child.stderr.on('data', (d) => { if (o.onStderr) o.onStderr(String(d)); });
      child.on('exit', (code, sig) => ev.emit('exit', { code, sig }));
      child.on('error', (e) => ev.emit('exit', { error: e.message }));
      return child.pid;
    },
    keyframe() { return false; },   // a pipe cannot ask the encoder: its keyframe interval is the bound
    stop() { if (child && child.exitCode === null) child.kill('SIGTERM'); },
    pid: () => (child ? child.pid : 0),
  });
}

// A raw .h264 file played at fps (looped by default). keyframe() jumps to the next IDR at once.
export function h264File(file, o = {}) {
  const ev = new EventEmitter();
  const fps = Math.max(1, Math.min(60, +o.fps || 15));
  const cut = accessUnits();
  const aus = cut.push(fs.readFileSync(file)).concat(cut.flush());
  if (!aus.some(isIdr)) throw new Error('h264File: ' + file + ' holds no IDR picture');
  const idr = aus.map(isIdr);
  let i = 0, timer = null, jump = false;
  return Object.assign(ev, {
    frames: aus.length,
    start(onAu) {
      i = idr.indexOf(true);
      timer = setInterval(() => {
        if (jump) { jump = false; let k = (i + 1) % aus.length; while (!idr[k]) k = (k + 1) % aus.length; i = k; }
        if (i >= aus.length) { if (o.loop === false) { clearInterval(timer); ev.emit('exit', { code: 0 }); return; } i = 0; }
        onAu(aus[i], Date.now());
        i++;
      }, 1000 / fps);
      return 0;
    },
    keyframe() { jump = true; return true; },
    stop() { if (timer) clearInterval(timer); timer = null; },
  });
}

// Open the seat's H.264 camera and feed it from a source. o: { blur (0 = No blur, the default) }.
// THE CAMERA OUTLIVES A REJOIN. A core seat follows the site by itself: a new release (or a freeze resume) moves it into a
// new core process, and the old seat's camera port ends with it ('rejoined'). The source keeps running (an encoder is never
// restarted for it): the camera opens again on the seat that came back, asks the source for a keyframe so the new links
// start at once, and pictures that arrive while it reopens are dropped (st.dropped). stats().reopens counts the moves.
export async function pipeCamera(meet, source, o = {}) {
  const blur = o.blur === undefined ? 0 : o.blur;
  const st = { aus: 0, bytes: 0, asks: 0, dropped: 0, reopens: 0, startedAt: Date.now(), lastAuAt: 0 };
  let cam = null, offKf = null, stopped = false, opening = null;
  const open = async () => {
    const c = await meet.video.out.open({ codec: 'h264', blur });
    if (offKf) offKf();
    offKf = c.onKeyframe(() => { st.asks++; try { source.keyframe(); } catch (e) {} });
    cam = c;
    return c;
  };
  await open();
  const offRejoin = meet.on('rejoined', () => {
    if (stopped) return;
    cam = null;
    opening = (async () => {
      for (let i = 0; i < 5 && !stopped; i++) {
        try { await open(); st.reopens++; try { source.keyframe(); } catch (e) {} return; } catch (e) { await new Promise((r) => setTimeout(r, 1000)); }
      }
    })().finally(() => { opening = null; });
  });
  source.start((au, ms) => {
    st.aus++; st.bytes += au.length; st.lastAuAt = Date.now();
    if (cam) cam.write(au, ms); else st.dropped++;
  });
  return {
    get cam() { return cam; },
    stats: () => ({ ...st }),
    async stop() {
      stopped = true; offRejoin(); if (offKf) offKf();
      try { source.stop(); } catch (e) {}
      if (opening) await opening.catch(() => {});
      if (cam) await cam.close().catch(() => {});
    },
  };
}
