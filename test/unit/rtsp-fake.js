// A small in-process RTSP camera for the rtsp.js tests: OPTIONS, DESCRIBE (Basic or Digest auth), SETUP (TCP interleaved
// or UDP), PLAY, GET_PARAMETER, TEARDOWN, and a synthetic H.264 stream (IDR every `gop` pictures, FU-A for big NAL units,
// STAP-A for SEI + slice, single NAL units otherwise) with the sequence number and RTP clock near their wrap.
import net from 'node:net';
import dgram from 'node:dgram';
import crypto from 'node:crypto';

export const SPS = Buffer.from('Z0LAFtoCgL/lwEQAAAMABAAAAwB4PFi6gA==', 'base64');   // 640x360 constrained baseline
export const PPS = Buffer.from('aM48gA==', 'base64');
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

// The picture with index i: its NAL units (no start codes). Pictures carry their index in bytes 1..4 of the first unit.
export function picture(i, gop) {
  const idr = i % gop === 0;
  const body = (type, len) => { const b = Buffer.alloc(len, (i * 13) & 0xff); b[0] = 0x60 | type; b.writeUInt32BE(i, 1); return b; };
  if (idr) return [body(5, 2600)];
  if (i % 3 === 0) return [Buffer.from([0x06, 0x05, 0x01, 0x00]), body(1, 300)];
  return [body(1, 400)];
}

export function packetize(nals, mtu = 1000) {
  const out = [];
  if (nals.length === 2 && nals[0].length + nals[1].length + 5 <= mtu) {
    out.push(Buffer.concat([Buffer.from([0x18]), u16(nals[0].length), nals[0], u16(nals[1].length), nals[1]]));
    return out;
  }
  for (const n of nals) {
    if (n.length <= mtu) { out.push(n); continue; }
    const ind = (n[0] & 0xe0) | 28, type = n[0] & 0x1f;
    for (let o = 1; o < n.length; o += mtu) {
      const end = o + mtu >= n.length;
      out.push(Buffer.concat([Buffer.from([ind, (o === 1 ? 0x80 : 0) | (end ? 0x40 : 0) | type]), n.subarray(o, Math.min(n.length, o + mtu))]));
    }
  }
  return out;
}
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };

export function rtp(pt, seq, ts, marker, payload, ssrc = 0x1234) {
  const h = Buffer.alloc(12);
  h[0] = 0x80; h[1] = (marker ? 0x80 : 0) | pt; h.writeUInt16BE(seq & 0xffff, 2); h.writeUInt32BE(ts >>> 0, 4); h.writeUInt32BE(ssrc, 8);
  return Buffer.concat([h, payload]);
}

// o: { user, pass, auth: 'digest'|'basic'|null, codec: 'H264'|'H265', fps (50), gop (10), udpSilent, startAt (picture
//      index the stream starts at on each connection), audio (PCMU track), sprop (true), bFrames }
export async function fakeCamera(o = {}) {
  const fps = o.fps || 50, gop = o.gop || 10;
  const nonce = crypto.randomBytes(8).toString('hex');
  const s = { requests: [], authHeaders: [], conns: 0, sockets: new Set(), paused: false, timers: new Set(), dropNext: null };
  const ok = (req) => {
    if (!o.auth) return true;
    const a = req.headers.authorization;
    if (!a) return false;
    s.authHeaders.push(a);
    if (o.auth === 'basic') return a === 'Basic ' + Buffer.from(o.user + ':' + o.pass).toString('base64');
    const p = {};
    for (const m of a.slice(7).matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]+))/g)) p[m[1]] = m[2] !== undefined ? m[2] : m[3];
    if (p.username !== o.user || p.nonce !== nonce || p.uri !== req.uri) return false;
    const ha1 = md5(`${o.user}:cam:${o.pass}`), ha2 = md5(`${req.method}:${req.uri}`);
    return p.response === md5(`${ha1}:${nonce}:${p.nc}:${p.cnonce}:${p.qop}:${ha2}`);
  };
  const challenge = () => (o.auth === 'basic' ? 'WWW-Authenticate: Basic realm="cam"\r\n' : `WWW-Authenticate: Digest realm="cam", nonce="${nonce}", qop="auth"\r\nWWW-Authenticate: Basic realm="cam"\r\n`);
  const sdp = () => {
    const vid = o.codec === 'H265' ? 'm=video 0 RTP/AVP 96\r\na=rtpmap:96 H265/90000\r\na=control:trackID=0\r\n'
      : `m=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\na=fmtp:96 packetization-mode=1;profile-level-id=42c016${o.sprop === false ? '' : ';sprop-parameter-sets=' + SPS.toString('base64') + ',' + PPS.toString('base64')}\r\na=control:trackID=0\r\n`;
    const aud = o.audio ? 'm=audio 0 RTP/AVP 0\r\na=control:trackID=1\r\n' : '';
    return 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=cam\r\nt=0 0\r\na=control:*\r\n' + vid + aud;
  };
  const server = net.createServer((sock) => {
    s.conns++; s.sockets.add(sock);
    const conn = { tracks: {}, i: o.startAt || 0, seq: 65530, ts: 0xffffffff - 20000, aseq: 1, ats: 0, timer: null };
    let buf = '';
    const send = (status, cseq, extra = '', body = '') => sock.write(`RTSP/1.0 ${status}\r\nCSeq: ${cseq}\r\n${extra}${body ? 'Content-Length: ' + Buffer.byteLength(body) + '\r\n' : ''}\r\n${body}`);
    const out = (track, pkt) => {
      if (track.tcp) { const h = Buffer.from([0x24, track.ch, 0, 0]); h.writeUInt16BE(pkt.length, 2); sock.write(Buffer.concat([h, pkt])); }
      else if (!o.udpSilent) udp.send(pkt, track.port, '127.0.0.1');
    };
    const tick = () => {
      if (s.paused) return;
      const v = conn.tracks.video;
      if (!v) return;
      // o.bFrames: every third picture of a GOP is a non-reference B-frame, stamped two pictures back (out of display order)
      const isB = o.bFrames && conn.i % gop % 3 === 2;
      let nals = picture(conn.i, gop);
      if (isB) nals = nals.map((n) => { const c = Buffer.from(n); if ((c[0] & 0x1f) === 1) c[0] = 0x01; return c; });
      const ts = isB ? (conn.ts - 2 * 90000 / fps) >>> 0 : conn.ts;
      const pk = packetize(nals);
      pk.forEach((p, k) => {
        const seq = conn.seq; conn.seq = (conn.seq + 1) & 0xffff;
        if (s.dropNext && s.dropNext(conn.i, k, pk.length)) return;   // a lost packet
        out(v, rtp(96, seq, ts, k === pk.length - 1, p));
      });
      conn.i++; conn.ts = (conn.ts + 90000 / fps) >>> 0;
      if (conn.tracks.audio) { out(conn.tracks.audio, rtp(0, conn.aseq++, conn.ats, false, Buffer.alloc(160, 0x00))); conn.ats += 160; }
    };
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      for (;;) {
        const e = buf.indexOf('\r\n\r\n');
        if (e < 0) return;
        const lines = buf.slice(0, e).split('\r\n'); buf = buf.slice(e + 4);
        const [method, uri] = lines[0].split(' ');
        const headers = {};
        for (const l of lines.slice(1)) { const i = l.indexOf(':'); if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); }
        const req = { method, uri, headers };
        s.requests.push({ method, uri, session: headers.session, transport: headers.transport });
        const cseq = headers.cseq;
        if (method === 'OPTIONS') { send('200 OK', cseq, 'Public: OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN, GET_PARAMETER\r\n'); continue; }
        if (method !== 'GET_PARAMETER' && method !== 'TEARDOWN' && !ok(req)) { send('401 Unauthorized', cseq, challenge()); continue; }
        if (method === 'DESCRIBE') { send('200 OK', cseq, `Content-Base: rtsp://127.0.0.1:${port}/cam/\r\nContent-Type: application/sdp\r\n`, sdp()); continue; }
        if (method === 'SETUP') {
          const kind = uri.endsWith('trackID=1') ? 'audio' : 'video';
          const t = headers.transport || '';
          const il = /interleaved=(\d+)/.exec(t), cp = /client_port=(\d+)/.exec(t);
          if (il) { conn.tracks[kind] = { tcp: true, ch: +il[1] }; send('200 OK', cseq, `Session: 12345678;timeout=${o.timeout || 60}\r\nTransport: RTP/AVP/TCP;unicast;interleaved=${il[1]}-${+il[1] + 1}\r\n`); }
          else if (cp && o.noUdp) send('461 Unsupported Transport', cseq);
          else { conn.tracks[kind] = { tcp: false, port: +cp[1] }; send('200 OK', cseq, `Session: 12345678;timeout=${o.timeout || 60}\r\nTransport: RTP/AVP;unicast;client_port=${cp[1]}-${+cp[1] + 1};server_port=${udpPort}-${udpPort + 1}\r\n`); }
          continue;
        }
        if (method === 'PLAY') { send('200 OK', cseq, 'Session: 12345678\r\nRTP-Info: url=trackID=0;seq=1\r\n'); conn.timer = setInterval(tick, 1000 / fps); s.timers.add(conn.timer); continue; }
        if (method === 'GET_PARAMETER') { send('200 OK', cseq, 'Session: 12345678\r\n'); continue; }
        if (method === 'TEARDOWN') { send('200 OK', cseq); clearInterval(conn.timer); continue; }
        send('501 Not Implemented', cseq);
      }
    });
    const end = () => { clearInterval(conn.timer); s.timers.delete(conn.timer); s.sockets.delete(sock); };
    sock.on('close', end); sock.on('error', end);
  });
  const udp = dgram.createSocket('udp4');
  await new Promise((r) => udp.bind(0, '127.0.0.1', r));
  const udpPort = udp.address().port;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return Object.assign(s, {
    port,
    url: (cred) => `rtsp://${cred ? cred + '@' : ''}127.0.0.1:${port}/cam`,
    dropAll() { for (const k of s.sockets) k.destroy(); },
    async close() { for (const t of s.timers) clearInterval(t); for (const k of s.sockets) k.destroy(); udp.close(); await new Promise((r) => server.close(r)); },
  });
}
