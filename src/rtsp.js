// An IP camera's RTSP stream as an H.264 camera source for core mode (join({ core: true, camera: 'h264' })), with no
// re-encode and no ffmpeg: this file speaks RTSP 1.0 and RTP itself, so a small board only carries the bytes.
//
//   rtspCamera(url, o) -> a source for pipeCamera (same shape as h264Process): { start(onAu), keyframe(), stop(), stats(),
//                         on('exit'|'reconnect'|'connect'|'audio'|'problem', fn) }
//     url: rtsp://user:password@camera:554/path (user and password are optional; Basic and Digest auth are both spoken).
//          The user name and password never reach a log, an event or an error: every URL there reads rtsp://***@host/...
//     o.transport: 'tcp' (default: RTP inside the RTSP connection, through any firewall), 'udp' (RTP on its own ports,
//          less delay on a clean LAN) or 'auto' (UDP; TCP from then on when no RTP comes in o.udpWaitMs).
//     o.stallMs (10000): no video for this long ends the session and starts a new one.
//     o.audio: also carry the camera's G.711 sound (PCMU or PCMA): 'audio' events { pcm: Int16Array, rate: 8000, ms }.
//          AAC and other codecs are not carried (logged once).
//     o.log(line): where to say what happens (connects, reconnects, why). Lines are already redacted.
//
// What it does: OPTIONS, DESCRIBE (H.264 track, its payload type, sprop-parameter-sets, control URLs, Content-Base),
// SETUP, PLAY, keepalive (GET_PARAMETER when the camera lists it, else OPTIONS) at half the session timeout, TEARDOWN at
// stop. RTP is cut into access units (single NAL units, STAP-A, FU-A; STAP-B, MTAP and FU-B are dropped: interleaved
// mode, which cameras do not use) at the marker bit or when the RTP timestamp changes. A lost packet drops pictures until
// the next IDR (what a decoder would have to do), and so does every (re)connect: the first picture after one is always an
// IDR, with the SDP's SPS and PPS put before it when the stream does not carry them. Capture times come from the RTP
// clock (90 kHz, 32-bit wrap undone), anchored to wall time at the first picture and anchored again when they fall more
// than o.driftMs (1000) behind it, never going backwards: pictures that arrive in a burst after a stall keep their spacing.
// The session ends on a closed connection, an error, or a stall; a new one starts after 1, 2, 4 .. 30 s (back to 1 s
// after a good minute). A refused user name or password waits 1, 2, 4 .. 10 min (many cameras lock a user out after a
// few failed logins) and stays in stats().problem until a session plays. The source only ends when stop() is called ('exit' { code: 0, stopped: true }) or when the camera
// sends no H.264 at all (H.265: 'exit' { error }, set the camera to H.264). A camera that sends B-frames keeps going
// with them left out (see h264Depacketizer), says so once ('problem' { kind: 'b-frames', message }) and keeps it in
// stats().problem for the camera's health line.
//
// keyframe() returns false: RTSP cannot ask a camera for a keyframe, so a viewer who lost the picture waits for the
// camera's next one. Set the camera's I-frame interval to 1-2 s (docs/security-camera.md).
import net from 'node:net';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const SC = Buffer.from([0, 0, 0, 1]);
const nalType = (b) => b & 0x1f;
const UA = 'gifos-agent-rtsp';

// Every rtsp:// URL in a string loses its user name and password.
export function redact(s) {
  return String(s).replace(/(rtsps?:\/\/)[^/@\s]*@/gi, '$1***@');
}

class RtspError extends Error {
  constructor(msg, kind, fatal) { super(redact(msg)); this.kind = kind || 'error'; this.fatal = !!fatal; }
}

// ---- URL -------------------------------------------------------------------------------------------------------------
export function parseRtspUrl(url) {
  let u;
  try { u = new URL(url); } catch (e) { throw new RtspError('not an RTSP URL: ' + url, 'url', true); }
  if (!/^rtsps?:$/i.test(u.protocol)) throw new RtspError('not an RTSP URL: ' + url, 'url', true);
  if (u.protocol.toLowerCase() === 'rtsps:') throw new RtspError('rtsps:// (RTSP over TLS) is not spoken; use rtsp://', 'url', true);
  const dec = (s) => { try { return decodeURIComponent(s); } catch (e) { return s; } };
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: +u.port || 554,
    user: u.username ? dec(u.username) : '',
    pass: u.password ? dec(u.password) : '',
    plain: 'rtsp://' + u.host + u.pathname + u.search,   // what goes on the wire: no user name, no password
  };
}

// ---- SDP -------------------------------------------------------------------------------------------------------------
const STATIC_PT = { 0: { enc: 'PCMU', rate: 8000, ch: 1 }, 8: { enc: 'PCMA', rate: 8000, ch: 1 }, 26: { enc: 'JPEG', rate: 90000, ch: 1 } };

// The SDP of a DESCRIBE answer -> { control, video: { pt, clock, control, sps, pps, mode } | null, audio: {...} | null,
//                                   h265: bool, videoCodecs: [names] }
export function parseSdp(text) {
  const out = { control: null, media: [] };
  let cur = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length < 2 || line[1] !== '=') continue;
    const k = line[0], v = line.slice(2);
    if (k === 'm') {
      const f = v.split(/\s+/);
      cur = { type: f[0], proto: f[2], pts: f.slice(3).map(Number).filter((n) => Number.isInteger(n)), rtpmap: {}, fmtp: {}, control: null };
      out.media.push(cur);
      continue;
    }
    if (k !== 'a') continue;
    const i = v.indexOf(':');
    const name = (i < 0 ? v : v.slice(0, i)).trim().toLowerCase(), val = i < 0 ? '' : v.slice(i + 1).trim();
    if (name === 'control') { if (cur) cur.control = val; else out.control = val; }
    else if (cur && name === 'rtpmap') {
      const m = /^(\d+)\s+([^/\s]+)\/(\d+)(?:\/(\d+))?/.exec(val);
      if (m) cur.rtpmap[+m[1]] = { enc: m[2].toUpperCase(), rate: +m[3], ch: m[4] ? +m[4] : 1 };
    } else if (cur && name === 'fmtp') {
      const m = /^(\d+)\s+(.*)$/.exec(val);
      if (m) {
        const p = {};
        for (const kv of m[2].split(';')) { const j = kv.indexOf('='); if (j > 0) p[kv.slice(0, j).trim().toLowerCase()] = kv.slice(j + 1).trim(); }
        cur.fmtp[+m[1]] = p;
      }
    }
  }
  const enc = (m, pt) => m.rtpmap[pt] || STATIC_PT[pt] || { enc: 'PT' + pt, rate: 0, ch: 1 };
  out.video = null; out.audio = null; out.h265 = false; out.videoCodecs = [];
  for (const m of out.media) {
    if (m.type === 'video') {
      for (const pt of m.pts) {
        const e = enc(m, pt);
        out.videoCodecs.push(e.enc);
        if (e.enc === 'H265' || e.enc === 'HEVC') out.h265 = true;
        if (e.enc === 'H264' && !out.video) {
          const f = m.fmtp[pt] || {};
          let sps = null, pps = null;
          for (const b of (f['sprop-parameter-sets'] || '').split(',')) {
            if (!b) continue;
            const nal = Buffer.from(b, 'base64');
            if (!nal.length) continue;
            if (nalType(nal[0]) === 7 && !sps) sps = nal;
            else if (nalType(nal[0]) === 8 && !pps) pps = nal;
          }
          out.video = { pt, clock: e.rate || 90000, control: m.control, sps, pps, mode: f['packetization-mode'] !== undefined ? +f['packetization-mode'] : 0, profileLevelId: f['profile-level-id'] || '' };
        }
      }
    } else if (m.type === 'audio' && !out.audio && m.pts.length) {
      const pt = m.pts[0], e = enc(m, pt);
      out.audio = { pt, enc: e.enc, rate: e.rate, ch: e.ch, control: m.control, carried: (e.enc === 'PCMU' || e.enc === 'PCMA') && e.rate === 8000 && e.ch === 1 };
    }
  }
  return out;
}

// A track's control attribute against the session's base URL (Content-Base): absolute as is, '*' or none is the base,
// anything else is appended to the base (what cameras expect, and what ffmpeg and live555 do).
export function resolveControl(base, control) {
  if (!control || control === '*') return base;
  if (/^rtsps?:\/\//i.test(control)) return control;
  return base.replace(/\/*$/, '/') + control.replace(/^\/+/, '');
}

// ---- auth ------------------------------------------------------------------------------------------------------------
// WWW-Authenticate values -> [{ scheme: 'digest'|'basic'|..., p: { realm, nonce, ... } }]
export function parseChallenges(values) {
  const out = [];
  for (const v of [].concat(values || [])) {
    const m = /^\s*([A-Za-z-]+)\s*(.*)$/.exec(String(v));
    if (!m) continue;
    const p = {};
    const re = /([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g;
    let x;
    while ((x = re.exec(m[2]))) p[x[1].toLowerCase()] = x[2] !== undefined ? x[2].replace(/\\(.)/g, '$1') : x[3];
    out.push({ scheme: m[1].toLowerCase(), p });
  }
  return out;
}

const DIGEST_ALGS = ['MD5', 'MD5-SESS', 'SHA-256', 'SHA-256-SESS'];

// The Authorization header for one Digest request (RFC 2617 / 7616: MD5, SHA-256, their -sess forms, qop=auth or none).
export function digestHeader({ method, uri, user, pass, ch, nc = 1, cnonce = '' }) {
  const alg = (ch.algorithm || 'MD5').toUpperCase();
  const H = (s) => crypto.createHash(alg.startsWith('SHA-256') ? 'sha256' : 'md5').update(s).digest('hex');
  let ha1 = H(`${user}:${ch.realm || ''}:${pass}`);
  if (alg.endsWith('-SESS')) ha1 = H(`${ha1}:${ch.nonce}:${cnonce}`);
  const ha2 = H(`${method}:${uri}`);
  const qop = ch.qop && ch.qop.split(',').map((s) => s.trim().toLowerCase()).includes('auth') ? 'auth' : null;
  const ncs = nc.toString(16).padStart(8, '0');
  const response = qop ? H(`${ha1}:${ch.nonce}:${ncs}:${cnonce}:${qop}:${ha2}`) : H(`${ha1}:${ch.nonce}:${ha2}`);
  let h = `Digest username="${user}", realm="${ch.realm || ''}", nonce="${ch.nonce}", uri="${uri}", response="${response}"`;
  if (ch.algorithm) h += `, algorithm=${ch.algorithm}`;
  if (ch.opaque !== undefined) h += `, opaque="${ch.opaque}"`;
  if (qop) h += `, qop=${qop}, nc=${ncs}, cnonce="${cnonce}"`;
  return h;
}

// The camera's challenges -> { header(method, uri) } (Digest when offered, else Basic), or null when none is spoken.
function authFor(challenges, user, pass) {
  const d = challenges.find((c) => c.scheme === 'digest' && c.p.nonce && DIGEST_ALGS.includes((c.p.algorithm || 'MD5').toUpperCase()));
  if (d) {
    let nc = 0;
    const cnonce = crypto.randomBytes(8).toString('hex');
    return { scheme: 'digest', header: (method, uri) => digestHeader({ method, uri, user, pass, ch: d.p, nc: ++nc, cnonce }) };
  }
  if (challenges.some((c) => c.scheme === 'basic')) {
    const h = 'Basic ' + Buffer.from(user + ':' + pass).toString('base64');
    return { scheme: 'basic', header: () => h };
  }
  return null;
}

// ---- RTP -------------------------------------------------------------------------------------------------------------
export function parseRtp(b) {
  if (!b || b.length < 12 || (b[0] >> 6) !== 2) return null;
  const cc = b[0] & 0x0f;
  let off = 12 + cc * 4;
  if (b[0] & 0x10) { if (b.length < off + 4) return null; off += 4 + b.readUInt16BE(off + 2) * 4; }
  let end = b.length;
  if (b[0] & 0x20) end -= b[b.length - 1];
  if (end < off) return null;
  return { pt: b[1] & 0x7f, marker: (b[1] & 0x80) !== 0, seq: b.readUInt16BE(2), ts: b.readUInt32BE(4), ssrc: b.readUInt32BE(8), payload: b.subarray(off, end) };
}

// RTP H.264 (RFC 6184) -> access units. onAu(nals, ts32, idr) gets the NAL units (no start codes) of one picture.
// A sequence gap breaks the picture it falls in and the next one, and nothing is handed out until a whole IDR comes;
// reset() (a new session) does the same. IDRs without parameter sets get the newest SPS / PPS seen (the stream's own, else
// the ones given by setParams: the SDP's).
// A picture whose RTP timestamp is earlier than one already handed on (a B-frame: the camera sends pictures out of
// display order) is left out: a browser's WebRTC decoder takes pictures only in display order and asks for a new keyframe
// at the first one that is not (every picture up to the next IDR is then lost, and the viewer sees ~1 picture a second).
// Without them the stream is the camera's I and P pictures, whole. One that other pictures refer to (nal_ref_idc > 0,
// a 'B-pyramid') also stops the stream until the next IDR, since what follows may need it. Counted in reordered /
// reorderedRef: the camera's B-frames should be turned off (docs/security-camera.md).
export function h264Depacketizer(onAu) {
  let expect = null, curTs = null, nals = [], broken = false, needIdr = true, fu = null, size = 0, lastTs = null;
  let sps = null, pps = null;
  const st = { packets: 0, lost: 0, pictures: 0, idrs: 0, dropped: 0, unsupported: 0, late: 0, reordered: 0, reorderedRef: 0 };
  const finish = () => {
    if (curTs === null) return;
    const list = nals, ts = curTs, bad = broken || fu !== null;
    nals = []; curTs = null; broken = false; fu = null; size = 0;
    if (!list.length) return;
    if (bad) { st.dropped++; needIdr = true; return; }
    let idr = false, hasSps = false, hasPps = false, ref = 0;
    for (const n of list) {
      const t = nalType(n[0]);
      if (t === 5) idr = true;
      else if (t === 7) { hasSps = true; sps = n; }
      else if (t === 8) { hasPps = true; pps = n; }
      if (t >= 1 && t <= 5) ref |= (n[0] >> 5) & 3;
    }
    if (!idr && lastTs !== null && ((ts - lastTs) | 0) < 0) {   // out of display order: a B-frame
      st.reordered++;
      if (ref) { st.reorderedRef++; needIdr = true; }
      return;
    }
    if (needIdr && !idr) { st.dropped++; return; }
    needIdr = false; lastTs = ts;
    if (idr) {
      if (!hasPps && pps) list.unshift(pps);
      if (!hasSps && sps) list.unshift(sps);
      st.idrs++;
    }
    st.pictures++;
    onAu(list, ts, idr);
  };
  const lose = () => { broken = true; needIdr = true; fu = null; };
  return {
    stats: () => ({ ...st }),
    setParams(s, p) { if (s) sps = s; if (p) pps = p; },
    params: () => ({ sps, pps }),
    reset() { expect = null; curTs = null; nals = []; broken = false; fu = null; size = 0; needIdr = true; lastTs = null; },
    push(p) {
      st.packets++;
      if (expect !== null && p.seq !== expect) {
        const gap = (p.seq - expect) & 0xffff;
        if (gap >= 0x8000) { st.late++; return; }   // older than one already handed on (a duplicate or a reordered one)
        st.lost += gap;
        if (curTs !== null && p.ts !== curTs) { broken = true; finish(); }   // the picture before the gap lost its tail
        lose();                                                             // and the one this packet is in, its head
      }
      expect = (p.seq + 1) & 0xffff;
      if (curTs !== null && p.ts !== curTs) finish();
      if (curTs === null) curTs = p.ts;
      const pl = p.payload;
      if (pl.length) {
        const t = nalType(pl[0]);
        if (t >= 1 && t <= 23) { nals.push(pl); size += pl.length; }
        else if (t === 24) {                                   // STAP-A: [hdr][size16 nal]...
          let o = 1;
          while (o + 2 <= pl.length) {
            const n = pl.readUInt16BE(o); o += 2;
            if (!n || o + n > pl.length) { broken = true; break; }
            nals.push(pl.subarray(o, o + n)); o += n; size += n;
          }
        } else if (t === 28) {                                 // FU-A: [indicator][header S E . type][fragment]
          if (pl.length < 2) broken = true;
          else {
            const h = pl[1], start = (h & 0x80) !== 0, end = (h & 0x40) !== 0;
            if (start) { if (fu) broken = true; fu = [Buffer.from([(pl[0] & 0xe0) | (h & 0x1f)]), pl.subarray(2)]; }
            else if (!fu) broken = true;                       // a middle or end with no start: its start was lost
            else fu.push(pl.subarray(2));
            if (fu && end) { const n = Buffer.concat(fu); nals.push(n); size += n.length; fu = null; }
          }
        } else if (t === 25 || t === 26 || t === 27 || t === 29) { st.unsupported++; broken = true; }   // STAP-B, MTAP, FU-B
        if (size > 8 * 1024 * 1024) broken = true;             // not a picture any camera sends
      }
      if (p.marker && fu === null) finish();
    },
    flush: finish,
  };
}

// RTP clock -> capture ms: the 32-bit timestamp unwrapped, anchored to wall time at the first picture, anchored again
// when it falls driftMs behind wall time or aheadMs ahead (a jump), and never going backwards (B-frames are counted).
export function rtpClock(rate = 90000, o = {}) {
  const driftMs = o.driftMs || 1000, aheadMs = o.aheadMs || 10000;
  let last32 = null, ext = 0, anchorExt = 0, anchorMs = null, lastMs = -Infinity;
  const st = { anchors: 0, backwards: 0 };
  return {
    stats: () => ({ ...st }),
    reset() { last32 = null; anchorMs = null; },     // a new session: the next picture anchors again
    ms(ts32, now) {
      if (last32 === null) ext = 0;
      else { const d = (ts32 - last32) | 0; if (d < 0) st.backwards++; ext += d; }
      last32 = ts32;
      let m = anchorMs === null ? NaN : anchorMs + (ext - anchorExt) * 1000 / rate;
      if (!(m >= now - driftMs && m <= now + aheadMs)) {   // first picture, late by more than driftMs, or a jump ahead
        anchorMs = Math.max(now, lastMs + 1); anchorExt = ext; m = anchorMs; st.anchors++;
      }
      if (m <= lastMs) m = lastMs + 1;
      lastMs = m;
      return m;
    },
  };
}

// SPS -> { profile, level, width, height } (null when it cannot be read).
export function spsInfo(sps) {
  try {
    const b = [];
    for (let i = 1; i < sps.length; i++) {
      if (i + 2 < sps.length && sps[i] === 0 && sps[i + 1] === 0 && sps[i + 2] === 3) { b.push(0, 0); i += 2; continue; }
      b.push(sps[i]);
    }
    let pos = 0;
    const u = (n) => { let v = 0; for (let k = 0; k < n; k++) { if (pos >> 3 >= b.length) throw new Error('short'); v = v * 2 + ((b[pos >> 3] >> (7 - (pos & 7))) & 1); pos++; } return v; };
    const ue = () => { let z = 0; while (u(1) === 0) { z++; if (z > 31) throw new Error('bad'); } return (2 ** z) - 1 + u(z); };
    const se = () => { const k = ue(); return k & 1 ? (k + 1) / 2 : -(k / 2); };
    const profile = u(8), constraints = u(8), level = u(8);
    ue();
    let chroma = 1;
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
      chroma = ue(); if (chroma === 3) u(1);
      ue(); ue(); u(1);
      if (u(1)) for (let i = 0; i < (chroma !== 3 ? 8 : 12); i++) if (u(1)) { let last = 8, next = 8; for (let j = 0; j < (i < 6 ? 16 : 64); j++) { if (next) next = (last + se() + 256) % 256; last = next || last; } }
    }
    ue();
    const poc = ue();
    if (poc === 0) ue();
    else if (poc === 1) { u(1); se(); se(); const n = ue(); for (let i = 0; i < n; i++) se(); }
    ue(); u(1);
    const wMbs = ue() + 1, hMaps = ue() + 1, frameMbsOnly = u(1);
    if (!frameMbsOnly) u(1);
    u(1);
    let cl = 0, cr = 0, ct = 0, cb = 0;
    if (u(1)) { cl = ue(); cr = ue(); ct = ue(); cb = ue(); }
    const cx = chroma === 0 || chroma === 3 ? 1 : 2, cy = (chroma === 1 ? 2 : 1) * (2 - frameMbsOnly);
    const name = profile === 66 ? (constraints & 0x40 ? 'constrained baseline' : 'baseline') : profile === 77 ? 'main' : profile === 100 ? 'high' : 'profile ' + profile;
    return { profile: name, profileIdc: profile, level: level / 10, width: wMbs * 16 - (cl + cr) * cx, height: (2 - frameMbsOnly) * hMaps * 16 - (ct + cb) * cy };
  } catch (e) { return null; }
}

// G.711 -> PCM16
const ulaw = (x) => { x = ~x & 0xff; let t = ((x & 0x0f) << 3) + 0x84; t <<= (x & 0x70) >> 4; return x & 0x80 ? 0x84 - t : t - 0x84; };
const alaw = (x) => { x ^= 0x55; let t = (x & 0x0f) << 4; const s = (x & 0x70) >> 4; if (s === 0) t += 8; else { t += 0x108; if (s > 1) t <<= s - 1; } return x & 0x80 ? t : -t; };
const ULAW = Int16Array.from({ length: 256 }, (_, i) => ulaw(i)), ALAW = Int16Array.from({ length: 256 }, (_, i) => alaw(i));
export function g711(bytes, enc) {
  const tab = enc === 'PCMA' ? ALAW : ULAW, out = new Int16Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = tab[bytes[i]];
  return out;
}

// ---- RTSP connection -------------------------------------------------------------------------------------------------
// One TCP connection: requests out, answers in (matched by CSeq), interleaved '$' frames to onFrame(channel, bytes).
function rtspConnection(host, port, o) {
  const ev = new EventEmitter();
  const sock = net.connect({ host, port });
  sock.setNoDelay(true);
  sock.setKeepAlive(true, 10000);
  let buf = Buffer.alloc(0), cseq = 0, closed = false;
  const wait = new Map();
  const fail = (e) => { for (const w of wait.values()) { clearTimeout(w.timer); w.reject(e); } wait.clear(); };
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => { sock.destroy(); reject(new RtspError('no answer from ' + host + ':' + port + ' in ' + o.connectMs + ' ms', 'connect')); }, o.connectMs);
    sock.once('connect', () => { clearTimeout(t); resolve(); });
    sock.once('error', (e) => { clearTimeout(t); reject(new RtspError('cannot reach ' + host + ':' + port + ': ' + (e.code || e.message), 'connect')); });
  });
  sock.on('error', () => {});
  sock.on('close', () => { closed = true; fail(new RtspError('the camera closed the connection', 'closed')); ev.emit('close'); });
  sock.on('data', (d) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    let off = 0;
    const b = buf;
    while (off < b.length) {
      if (b[off] === 0x24) {                                   // '$' channel len16 payload
        if (b.length - off < 4) break;
        const len = b.readUInt16BE(off + 2);
        if (b.length - off < 4 + len) break;
        ev.emit('frame', b[off + 1], b.subarray(off + 4, off + 4 + len));
        off += 4 + len;
        continue;
      }
      if (b[off] < 0x41 || b[off] > 0x5a) { off++; continue; } // not '$' and not the start of an RTSP message: resync
      const end = b.indexOf('\r\n\r\n', off, 'latin1');
      if (end < 0) { if (b.length - off > 65536) off = b.length; break; }
      const lines = b.toString('latin1', off, end).split('\r\n');
      const headers = {};
      for (const l of lines.slice(1)) {
        const i = l.indexOf(':');
        if (i <= 0) continue;
        const k = l.slice(0, i).trim().toLowerCase(), v = l.slice(i + 1).trim();
        if (k === 'www-authenticate') (headers[k] = headers[k] || []).push(v);
        else headers[k] = v;
      }
      const cl = +headers['content-length'] || 0;
      if (b.length < end + 4 + cl) break;
      const body = b.toString('utf8', end + 4, end + 4 + cl);
      off = end + 4 + cl;
      const first = lines[0];
      if (first.startsWith('RTSP/')) {
        const status = +first.split(' ')[1] || 0;
        const w = wait.get(+headers.cseq);
        if (w) { wait.delete(+headers.cseq); clearTimeout(w.timer); w.resolve({ status, reason: first.split(' ').slice(2).join(' '), headers, body }); }
      } else if (!closed) {                                    // the camera asks something (rare): a plain OK
        sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + (headers.cseq || 0) + '\r\nUser-Agent: ' + UA + '\r\n\r\n');
      }
    }
    buf = off >= b.length ? Buffer.alloc(0) : b.subarray(off);
  });
  return Object.assign(ev, {
    ready,
    sock,
    remote: () => (sock.remoteAddress || '').replace(/^::ffff:/, ''),
    request(method, uri, headers = {}) {
      if (closed) return Promise.reject(new RtspError('the connection is closed', 'closed'));
      const n = ++cseq;
      let msg = `${method} ${uri} RTSP/1.0\r\nCSeq: ${n}\r\nUser-Agent: ${UA}\r\n`;
      for (const [k, v] of Object.entries(headers)) if (v !== undefined && v !== null) msg += `${k}: ${v}\r\n`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { wait.delete(n); reject(new RtspError(method + ': no answer in ' + o.requestMs + ' ms', 'timeout')); }, o.requestMs);
        wait.set(n, { resolve, reject, timer });
        sock.write(msg + '\r\n');
      });
    },
    close() { closed = true; fail(new RtspError('closed', 'closed')); sock.destroy(); },
  });
}

// Two UDP sockets on an even port and the next one (RTP, RTCP).
async function udpPair() {
  for (let k = 0; k < 30; k++) {
    const p = 2 * (16000 + crypto.randomInt(0, 14000));
    const a = dgram.createSocket('udp4'), b = dgram.createSocket('udp4');
    const bind = (s, port) => new Promise((res) => { s.once('error', () => res(false)); s.bind(port, () => res(true)); });
    if ((await bind(a, p)) && (await bind(b, p + 1))) {
      a.on('error', () => {}); b.on('error', () => {});
      try { a.setRecvBufferSize(2 * 1024 * 1024); } catch (e) {}
      return { rtp: a, rtcp: b, port: p };
    }
    try { a.close(); } catch (e) {}
    try { b.close(); } catch (e) {}
  }
  throw new RtspError('no free UDP port pair', 'udp');
}

// ---- the source ------------------------------------------------------------------------------------------------------
export function rtspCamera(url, o = {}) {
  const U = parseRtspUrl(url);
  const opt = {
    transport: o.transport || 'tcp',
    stallMs: o.stallMs || 10000,
    udpWaitMs: o.udpWaitMs || 3000,
    connectMs: o.connectMs || 10000,
    requestMs: o.requestMs || 10000,
    backoffMs: o.backoffMs || 1000,
    maxBackoffMs: o.maxBackoffMs || 30000,
    authBackoffMs: o.authBackoffMs || 60000,      // a refused password: slow, since many cameras lock the user out after a few
    maxAuthBackoffMs: o.maxAuthBackoffMs || 600000,
    goodMs: o.goodMs || 60000,
    keepaliveMs: o.keepaliveMs || 0,
  };
  if (!['tcp', 'udp', 'auto'].includes(opt.transport)) throw new RtspError("transport is 'tcp', 'udp' or 'auto'", 'opt', true);
  const say = (s) => { if (o.log) { try { o.log(redact(s)); } catch (e) {} } };
  const ev = new EventEmitter();
  const st = { packets: 0, bytes: 0, lost: 0, pictures: 0, idrs: 0, dropped: 0, unsupported: 0, reconnects: 0, sessions: 0,
    lastPictureAt: 0, connectedAt: 0, transport: null, codec: null, profile: null, level: null, width: 0, height: 0, audio: null,
    audioPackets: 0, lastError: null, clockAnchors: 0, bFrames: 0, bFramesRef: 0, problem: null };
  let onAu = null, stopped = false, sess = null, sleeper = null, udpOff = false, started = false;
  const clock = rtpClock(90000, { driftMs: o.driftMs, aheadMs: o.aheadMs });
  let aclock = null, warnedB = false, lastSps = null;
  const depack = h264Depacketizer((nals, ts32, idr) => {
    const parts = [];
    for (const n of nals) parts.push(SC, n);
    const au = Buffer.concat(parts);
    const now = Date.now();
    const ms = clock.ms(ts32, now);
    const cs = clock.stats();
    st.clockAnchors = cs.anchors;
    st.pictures++; st.lastPictureAt = now;
    if (idr) {
      st.idrs++;
      const sps = nals.find((n) => nalType(n[0]) === 7);
      if (sps && !(lastSps && lastSps.equals(sps))) { lastSps = Buffer.from(sps); const i = spsInfo(sps); if (i) { st.profile = i.profile; st.level = i.level; st.width = i.width; st.height = i.height; } }
    }
    if (onAu) onAu(au, ms);
  });
  const B_FRAMES = "the camera sends B-frames (pictures out of display order), which viewers' browsers cannot show: they are left out, so viewers see fewer pictures a second. Turn B-frames off in the camera's video settings (a 'B-frame' or 'GOP' setting set to 0, or the H.264 profile set to Baseline)";
  const sync = () => {
    const d = depack.stats(); st.lost = d.lost; st.dropped = d.dropped; st.unsupported = d.unsupported; st.bFrames = d.reordered; st.bFramesRef = d.reorderedRef;
    if (d.reordered && !warnedB) { warnedB = true; st.problem = B_FRAMES; say(B_FRAMES); ev.emit('problem', { kind: 'b-frames', message: B_FRAMES }); }
  };

  async function session(tr) {
    const s = { tr, conn: null, udp: [], timers: [], ended: false, auth: null, sessionId: null, timeout: 60, lastVideoAt: 0, playAt: 0, goodSince: 0, gotRtp: false };
    sess = s;
    let resolveEnd;
    const done = new Promise((r) => { resolveEnd = r; });
    s.end = (why) => {
      if (s.ended) return;
      s.ended = true;
      for (const t of s.timers) clearInterval(t);
      for (const u of s.udp) { try { u.rtp.close(); } catch (e) {} try { u.rtcp.close(); } catch (e) {} }
      if (s.conn) s.conn.close();
      resolveEnd(why);
    };
    const req = async (method, uri, headers = {}) => {
      for (let tries = 0; ; tries++) {
        const h = { ...headers };
        if (s.sessionId) h.Session = s.sessionId;
        if (s.auth) h.Authorization = s.auth.header(method, uri);
        const r = await s.conn.request(method, uri, h);
        if (r.status !== 401) return r;
        if (!U.user) throw new RtspError('the camera wants a user name and password (401): put them in the URL, rtsp://user:password@camera/...', 'auth');
        if (tries >= 1) throw new RtspError('the camera refused the user name or password (401)', 'auth');
        s.auth = authFor(parseChallenges(r.headers['www-authenticate']), U.user, U.pass);
        if (!s.auth) throw new RtspError('the camera asks for an authentication this client does not speak: ' + (r.headers['www-authenticate'] || []).map((v) => v.split(' ')[0]).join(', '), 'auth');
      }
    };
    const run = async () => {
      s.conn = rtspConnection(U.host, U.port, opt);
      s.conn.on('close', () => s.end('the camera closed the connection'));
      await s.conn.ready;
      if (s.ended) return;
      let base = U.plain;
      const opts = await req('OPTIONS', base).catch(() => null);
      const publicList = opts && opts.status === 200 ? String(opts.headers.public || '').toUpperCase() : '';
      let d;
      for (let hops = 0; ; hops++) {
        d = await req('DESCRIBE', base, { Accept: 'application/sdp' });
        if (d.status >= 300 && d.status < 400 && d.headers.location && hops < 3) {
          const L = parseRtspUrl(d.headers.location);
          if (L.host !== U.host || L.port !== U.port) throw new RtspError('the camera redirects to another host (' + L.plain + '): give that URL', 'redirect');
          base = L.plain; continue;
        }
        break;
      }
      if (d.status !== 200) throw new RtspError('DESCRIBE ' + U.plain + ': ' + d.status + ' ' + d.reason, d.status === 404 ? 'notfound' : 'describe');
      const sdp = parseSdp(d.body);
      if (!sdp.video) {
        if (sdp.h265) throw new RtspError('the camera sends H.265 (HEVC): set the camera to H.264 (its video or stream settings); GifOS viewers decode H.264, and the camera is never re-encoded', 'h265', true);
        throw new RtspError('the camera sends no H.264 video (it offers: ' + (sdp.videoCodecs.join(', ') || 'no video') + '): set the camera to H.264', 'codec', true);
      }
      if (sdp.video.mode === 2) say('the camera uses interleaved packetization (mode 2): pictures in STAP-B/MTAP/FU-B are dropped');
      base = redactFree(d.headers['content-base'] || d.headers['content-location'] || base);
      st.codec = 'H264';
      depack.reset(); depack.setParams(sdp.video.sps, sdp.video.pps);
      if (sdp.video.sps) { const i = spsInfo(sdp.video.sps); if (i) { st.profile = i.profile; st.level = i.level; st.width = i.width; st.height = i.height; } }
      clock.reset();
      const tracks = [{ kind: 'video', ...sdp.video }];
      if (sdp.audio) {
        st.audio = sdp.audio.enc;
        if (o.audio && sdp.audio.carried) { tracks.push({ kind: 'audio', ...sdp.audio }); aclock = rtpClock(8000, { driftMs: o.driftMs }); }
        else if (o.audio) say('the camera sends ' + sdp.audio.enc + ' sound: not carried (only G.711, PCMU or PCMA, is)');
      }
      const byChannel = new Map();
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i];
        const uri = resolveControl(base, t.control);
        let th, pair = null;
        if (tr === 'tcp') th = `RTP/AVP/TCP;unicast;interleaved=${2 * i}-${2 * i + 1}`;
        else { pair = await udpPair(); s.udp.push(pair); th = `RTP/AVP;unicast;client_port=${pair.port}-${pair.port + 1}`; }
        const r = await req('SETUP', uri, { Transport: th });
        if (r.status === 461 && tr === 'udp') throw new RtspError('the camera does not take RTP over UDP (461)', 'udp-refused');
        if (r.status !== 200) throw new RtspError('SETUP ' + uri + ': ' + r.status + ' ' + r.reason, 'setup');
        if (r.headers.session && !s.sessionId) {
          const parts = r.headers.session.split(';');
          s.sessionId = parts[0].trim();
          const to = parts.map((x) => /timeout\s*=\s*(\d+)/i.exec(x)).find(Boolean);
          if (to) s.timeout = Math.max(5, +to[1]);
        }
        const tx = r.headers.transport || '';
        if (tr === 'tcp') {
          const m = /interleaved=(\d+)/i.exec(tx);
          byChannel.set(m ? +m[1] : 2 * i, t);
        } else {
          if (/\/TCP/i.test(tx)) throw new RtspError('the camera answered UDP with TCP', 'udp-refused');
          const m = /server_port=(\d+)(?:-(\d+))?/i.exec(tx);
          t.serverRtp = m ? +m[1] : 0; t.serverRtcp = m ? +(m[2] || +m[1] + 1) : 0;
          t.pair = pair;
        }
      }
      const onRtp = (t, bytes) => {
        if (s.ended) return;
        const p = parseRtp(bytes);
        if (!p || p.pt !== t.pt) return;
        s.gotRtp = true;
        if (t.kind === 'video') {
          s.lastVideoAt = Date.now();
          st.packets++; st.bytes += bytes.length;
          if (t.ssrc !== undefined && p.ssrc !== t.ssrc) { depack.reset(); clock.reset(); }   // the camera restarted its stream
          t.ssrc = p.ssrc;
          depack.push(p); sync();
          if (!s.goodSince && st.lastPictureAt >= s.playAt) s.goodSince = Date.now();
        } else {
          st.audioPackets++;
          if (ev.listenerCount('audio')) ev.emit('audio', { pcm: g711(p.payload, t.enc), rate: 8000, ms: aclock.ms(p.ts, Date.now()) });
        }
      };
      if (tr === 'tcp') s.conn.on('frame', (ch, bytes) => { const t = byChannel.get(ch); if (t) onRtp(t, bytes); });
      else {
        const from = s.conn.remote();
        for (const t of tracks) t.pair.rtp.on('message', (m, ri) => { if (ri.address.replace(/^::ffff:/, '') === from) onRtp(t, m); });
      }
      const play = await req('PLAY', resolveControl(base, sdp.control), { Range: 'npt=0.000-' });
      if (play.status !== 200) throw new RtspError('PLAY: ' + play.status + ' ' + play.reason, 'play');
      s.playAt = Date.now();
      st.connectedAt = s.playAt; st.transport = tr; st.sessions++;
      authOk();
      say('playing ' + U.plain + ' over ' + tr.toUpperCase() + ' (session timeout ' + s.timeout + ' s)');
      ev.emit('connect', { transport: tr, url: U.plain });
      const rr = (t) => {                                     // open the NAT path and tell the camera we are here
        if (tr !== 'udp' || !t.serverRtp) return;
        const r = Buffer.from([0x80, 0xc9, 0, 1, 0, 0, 0, 0]); r.writeUInt32BE(t.ssrc || 0, 4);
        try { t.pair.rtcp.send(r, t.serverRtcp, from2()); } catch (e) {}
      };
      const from2 = () => s.conn.remote() || U.host;
      if (tr === 'udp') for (const t of tracks) { try { t.pair.rtp.send(Buffer.from([0x80, t.pt, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), t.serverRtp, from2()); } catch (e) {} rr(t); }
      const kaMs = opt.keepaliveMs || Math.max(2500, s.timeout * 500);
      const kaMethod = publicList.includes('GET_PARAMETER') ? 'GET_PARAMETER' : 'OPTIONS';
      s.timers.push(setInterval(() => {
        req(kaMethod, kaMethod === 'OPTIONS' ? base : resolveControl(base, sdp.control)).catch(() => {});
        for (const t of tracks) rr(t);
      }, kaMs));
      s.timers.push(setInterval(() => {
        const now = Date.now();
        if (tr === 'udp' && !s.gotRtp && now - s.playAt > opt.udpWaitMs) s.end(new RtspError('no RTP over UDP in ' + opt.udpWaitMs + ' ms (a firewall?)', 'udp-silent'));
        else if (now - (s.lastVideoAt || s.playAt) > opt.stallMs) s.end(new RtspError('no video for ' + Math.round((now - (s.lastVideoAt || s.playAt)) / 1000) + ' s', 'stall'));
      }, Math.min(500, opt.stallMs / 4)));
      s.teardown = () => req('TEARDOWN', resolveControl(base, sdp.control)).catch(() => {});
    };
    run().catch((e) => s.end(e));
    const why = await done;
    return { why, goodMs: s.goodSince ? Date.now() - s.goodSince : 0 };
  }
  let authOk = () => {};
  const redactFree = (u) => { try { return parseRtspUrl(u).plain; } catch (e) { return U.plain; } };

  async function loop() {
    let attempt = 0, authAttempt = 0;
    authOk = () => { authAttempt = 0; if (st.problem && /password/.test(st.problem)) st.problem = warnedB ? B_FRAMES : null; };
    while (!stopped) {
      const tr = opt.transport === 'auto' ? (udpOff ? 'tcp' : 'udp') : opt.transport;
      const { why, goodMs } = await session(tr);
      sess = null;
      if (stopped) break;
      const e = why instanceof Error ? why : new RtspError(String(why), 'closed');
      st.lastError = e.message;
      if (e.fatal) { say('stopping: ' + e.message); stopped = true; ev.emit('exit', { error: e.message, kind: e.kind }); return; }
      let delay;
      if (opt.transport === 'auto' && tr === 'udp' && (e.kind === 'udp-silent' || e.kind === 'udp-refused' || e.kind === 'udp')) {
        udpOff = true; delay = 0;
        say('UDP: ' + e.message + '; TCP from now on');
      } else if (e.kind === 'auth') {
        delay = Math.min(opt.maxAuthBackoffMs, opt.authBackoffMs * 2 ** authAttempt);
        authAttempt++;
        st.problem = e.message + ': check the user name and password in the camera URL';
      } else {
        if (goodMs >= opt.goodMs) attempt = 0;
        delay = Math.min(opt.maxBackoffMs, opt.backoffMs * 2 ** attempt);
        attempt++;
      }
      st.reconnects++;
      say('session ended (' + e.message + '); again in ' + delay + ' ms');
      ev.emit('reconnect', { reason: e.message, kind: e.kind, delayMs: delay, attempt: e.kind === 'auth' ? authAttempt : attempt, transport: tr });
      if (delay) await new Promise((r) => { const t = setTimeout(r, delay); sleeper = () => { clearTimeout(t); r(); }; });
      sleeper = null;
    }
  }

  return Object.assign(ev, {
    url: U.plain,
    start(fn) {
      if (started) throw new Error('rtspCamera: already started');
      started = true; onAu = fn;
      loop().catch((e) => { stopped = true; ev.emit('exit', { error: redact(e && e.message) }); });
      return 0;
    },
    keyframe() { return false; },   // RTSP cannot ask a camera for one: its I-frame interval is the bound
    stats: () => { sync(); return { ...st, connected: !!(sess && sess.playAt && !sess.ended) }; },
    async stop() {
      if (stopped && !sess) return;
      stopped = true;
      if (sleeper) sleeper();
      const s = sess;
      if (s && !s.ended) {
        if (s.teardown) await Promise.race([s.teardown(), new Promise((r) => setTimeout(r, 1000))]);
        s.end('stopped');
      }
      setImmediate(() => ev.emit('exit', { code: 0, stopped: true }));
    },
  });
}
