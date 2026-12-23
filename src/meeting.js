// A meeting the agent is in. Every method is one call of the page's gifosAgent contract over a transport:
//   transport.call(name, args) -> Promise<{ok, ...}>
//   transport.onEvent(fn)      -> fn({type, data}) for every page event
//   transport.close()
// Errors come back as the page's own sentence (Error.message), ready to show a person.
import { lineMatches } from './protocol.js';
import { toWav, outRate, resampler } from './audio.js';
import { coded } from './errors.js';

class Queue {
  constructor() { this.items = []; this.waiters = []; this.done = false; }
  push(x) { if (this.done) return; const w = this.waiters.shift(); if (w) w({ value: x, done: false }); else this.items.push(x); }
  end() { this.done = true; for (const w of this.waiters.splice(0)) w({ value: undefined, done: true }); }
  next() {
    if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
    if (this.done) return Promise.resolve({ value: undefined, done: true });
    return new Promise((r) => this.waiters.push(r));
  }
}

const b64 = (buf) => Buffer.from(buf.buffer ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : buf).toString('base64');

export class Meeting {
  constructor(transport, opts = {}) {
    this.t = transport;
    this.opts = opts;
    this.handlers = new Map();
    this.queues = new Set();
    this.held = new Set();    // every port this Meeting opened and has not closed (PORTS OUTLIVE THE SEAT)
    this.ports = new Map();   // the port id each one has on the seat now -> its record
    this.closed = false;
    // SAYS IN FLIGHT: id -> finish. Every say ends from one place: its say.done, or the seat it played on going away
    // ('rejoining': a new core never finishes the old one's clip; _end: the meeting closed), so `await say()` never hangs.
    this.saying = new Map();
    this.sayEarly = new Map();   // a say.done that came before the say call's answer (only while a call is out)
    this.sayCalls = 0;
    this.t.onEvent((ev) => this._event(ev));
    const self = this;
    this.audio = {
      out: { open: (o) => self._audioOut(o) },
      in: { open: (o) => self._portIn('audio.in', o, (d) => ({ pcm: new Int16Array(new Uint8Array(Buffer.from(d.pcm, 'base64')).buffer), rate: d.rate, ts: d.ts })) },
    };
    this.video = {
      in: { open: (o) => self._portIn('video.in', o, (d) => ({ jpeg: d.jpeg ? Buffer.from(d.jpeg, 'base64') : null, rgb: d.rgb ? Buffer.from(d.rgb, 'base64') : null, width: d.w, height: d.h, blurred: !!d.blurred, ts: d.ts })) },
      out: { open: (o) => self._videoOut(o) },
    };
    this.stage = {
      ask: () => this.call('stage.ask'),
      leave: () => this.call('stage.leave'),
      // Play a video file to the Stage, as the host of a broadcast does with Rebroadcast ("Choose a video"). Viewers
      // see it marked Prerecorded. -> { pos, len, ended: Promise<{ pos, len, early, skips }> }
      play: (file, o) => self._play(file, o),
      playing: () => self._playing(),
      stop: () => self._stopPlaying(),
    };
    this.app = {
      run: (id) => this.call('app.run', { id }),
      stop: () => this.call('app.stop'),
      room: (op, args) => this.call('app.room', { op, args }),
      // the shared app's data, as the app itself reads and writes it: get, getAll, put, delete
      data: (op, collection, key, value) => this.call('app.data', { op, collection, key, value }),
    };
    this.agenda = { next: () => this.call('agenda.next'), set: (items) => this.call('agenda.set', { items }) };
    // gifos.tv: list the room this seat hosts, as "Publish to GifOS.tv" does on a page (the core's own listing order).
    //   list({ title, desc, category, tags, lang, tip, thumbnail: 'auto' | 'none' }) -> { url, delisted, thumb, thumbNote, unchanged }
    //   unlist() -> {}    state() -> { listed, url, onAir, delisted }
    this.tv = {
      list: (f) => self._tv('tv.list', f || {}),
      unlist: () => self._tv('tv.unlist', {}),
      state: () => self._tv('tv.state', {}),
    };
  }

  async _tv(name, args) {
    try { return await this.call(name, args); } catch (e) {
      if (/^No such action: tv\./.test(e.message)) {
        throw new Error('This GifOS release cannot list a room from a seat yet. List it once from any browser: open the room\'s link, ' +
          'tap Host password, then Publish to GifOS.tv in the Stream link card; then give the address it shows as listed (--listed <url>). ' +
          'The seat keeps that listing live.');
      }
      throw e;
    }
  }

  async call(name, args) {
    if (this.closed) throw coded('closed', 'This meeting is closed.');
    const r = await this.t.call(name, args || {});
    if (!r || r.ok === false) throw coded('page-error', (r && r.error) || 'The meeting page did not answer.');
    return r;
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(fn);
    return () => this.handlers.get(type).delete(fn);
  }

  _event(ev) {
    if (!ev || !ev.type) return;
    const port = ev.data && ev.data.port && this.ports.get(ev.data.port);
    if (port && (ev.type === 'audio.in.frame' || ev.type === 'video.in.frame')) { if (port.q) port.q.push(port.map(ev.data)); return; }
    // a port the seat closed. 'left': the seat left with it, as it does on its way to a new core (a rejoin follows, and
    // the port opens again there) or out of the meeting ('left' follows, and everything ends). Any other reason (the host,
    // 'replaced') is the port's end.
    if (port && ev.type === 'port.closed') { if (ev.data.why !== 'left') this._drop(port); return; }
    // THE SEAT CAME BACK in a new core (core mode: an update, a freeze resume, a relay that turned its old version away):
    // every port this Meeting opened opens again there, once the seat is seated.
    if (ev.type === 'rejoining') { for (const p of this.held) p.live = false; this._settleSays('rejoin'); }
    if (ev.type === 'say.done' && ev.data && ev.data.id) {
      const w = this.saying.get(ev.data.id);
      if (w) { this.saying.delete(ev.data.id); w(ev.data); } else if (this.sayCalls > 0) this.sayEarly.set(ev.data.id, ev.data);
    }
    if (ev.type === 'rejoined') for (const p of this.held) this._reopen(p);
    for (const fn of this.handlers.get(ev.type) || []) { try { fn(ev.data); } catch (e) { /* a handler's fault is its own */ } }
    for (const fn of this.handlers.get('*') || []) { try { fn(ev); } catch (e) {} }
    if (ev.type === 'line') for (const q of this.queues) if (lineMatches(ev.data, q.filter)) q.push(ev.data);
    if (ev.type === 'left') this._end();
  }

  // Lines from now on, filtered: {toMe, trusted, fromAdmin, kinds}. An async iterator that ends when the meeting does.
  lines(filter = {}) {
    const q = new Queue();
    q.filter = filter;
    this.queues.add(q);
    const self = this;
    return {
      [Symbol.asyncIterator]() { return this; },
      next: () => q.next(),
      return: () => { self.queues.delete(q); q.end(); return Promise.resolve({ value: undefined, done: true }); },
    };
  }

  async people() { return (await this.call('people')).people; }
  async state() { return (await this.call('state')).state; }

  // Say text aloud. The page plays the voice and writes the text as the agent's own spoken line (captioned from
  // the text, not from speech). A tts function {(text) -> {wav}|{pcm, rate}} or Kokoro makes the voice.
  async say(text, opts = {}) {
    const tts = this.opts.tts;
    if (!tts) throw new Error('No voice: pass { tts } to join(), or install kokoro-js.');
    const v = await tts(String(text), opts);
    const wav = v.wav ? v.wav : toWav(v.pcm, v.rate);
    // A busy page can finish a short clip before its answer to the call reaches us: _event keeps that say.done.
    let r;
    this.sayCalls++;
    try { r = await this.call('say', { text: String(text), wav: b64(wav), interrupt: opts.interrupt || 'stop' }); }
    finally { this.sayCalls--; }
    const early = this.sayEarly.get(r.id);
    this.sayEarly.delete(r.id);
    if (!this.sayCalls) this.sayEarly.clear();
    if (opts.wait === false) return r;
    if (early) return { ...r, ...early };
    if (this.closed) return { ...r, stopped: 'closed' };
    return new Promise((resolve) => { this.saying.set(r.id, (d) => resolve({ ...r, ...d })); });
  }
  _settleSays(why) {
    const all = [...this.saying.values()];
    this.saying.clear();
    for (const finish of all) finish({ stopped: why });
  }
  stopSaying() { return this.call('say.stop'); }
  // What this seat may do: the signed line items it holds now ({signed, label, roomLimit, admitAtFullDoor, captureOpenRoom,
  // turnVideoLinks, storage, meetings, agentHost, overflow, until, sources}). label is the plan's name, for display only:
  // decide on the line items. No plan held: the defaults, signed false.
  async rights() { return (await this.call('rights')).rights || null; }
  // Use a credentials GIF (a subscription file from Settings > Subscription, or a pass) in this seat: a path or the bytes.
  // Its bytes go only to this seat's page. -> the rights it now holds.
  async useCredentials(file) {
    const bytes = typeof file === 'string' ? (await import('node:fs/promises')).readFile(file) : file;
    return (await this.call('credentials', { gif_b64: b64(await bytes) })).rights || null;
  }
  chat(text) { return this.call('chat', { text }); }
  hand(up = true) { return this.call('hand', { up: !!up }); }
  mic(on) { return this.call('mic', { on: !!on }); }
  profile(p) { return this.call('profile', p); }
  // resolves once the goodbye has left (a process may exit right after it)
  async leave() { try { await this.call('leave'); } finally { await this._end(); } }

  // PORTS OUTLIVE THE SEAT. A core seat moves into a new core process when it follows the site (an update, a freeze
  // resume) and its old ports end with the old process. Every port opened through this Meeting (a camera, a voice, ears,
  // a face) is kept as a record { open, args, port } and opened again with the same arguments on the seat that came back,
  // once it is seated ('rejoined'): the handle you hold stays the same object, its calls go to the new port, and a call
  // made while it reopens waits for it. The source behind it (an encoder, your audio) never notices. A port the seat will
  // not open again (three refusals while seated) ends: an input's iterator finishes and 'port.lost' { kind, error } fires.
  async _open(kind, openName, args, extra) {
    const r = await this.call(openName, args);
    const rec = Object.assign({ kind, openName, args, port: r.port, info: r, gen: 0, ready: Promise.resolve(), reopened: new Set(), closed: false, live: true }, extra || {});
    this.ports.set(r.port, rec);
    this.held.add(rec);
    return rec;
  }

  _drop(rec) {
    if (rec.closed) return;
    rec.closed = true;
    this.held.delete(rec);
    if (this.ports.get(rec.port) === rec) this.ports.delete(rec.port);
    if (rec.q) rec.q.end();
  }

  _reopen(rec) {
    if (rec.closed || this.closed) return;
    const gen = ++rec.gen;
    if (this.ports.get(rec.port) === rec) this.ports.delete(rec.port);
    rec.live = false;
    rec.ready = (async () => {
      let refusals = 0, wait = 250, error = '';
      while (!this.closed && !rec.closed && rec.gen === gen) {
        const st = await this.t.call('state', {}).catch(() => null);
        if (st && st.ok !== false && st.state && st.state.joined) {
          const r = await this.t.call(rec.openName, rec.args).catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
          if (r && r.ok !== false && r.port) {
            if (rec.closed || rec.gen !== gen || this.closed) { this.t.call(rec.closeName || rec.kind + '.close', { port: r.port }).catch(() => {}); return; }
            rec.port = r.port; rec.info = r; rec.live = true;
            this.ports.set(r.port, rec);
            for (const fn of rec.reopened) { try { fn(r); } catch (e) {} }
            this._event({ type: 'port.reopened', data: { kind: rec.kind, port: r.port } });
            return;
          }
          error = (r && r.error) || 'The meeting did not open it again.';
          if (++refusals >= 3) {
            this._drop(rec);
            this._event({ type: 'port.lost', data: { kind: rec.kind, error } });
            return;
          }
        }
        await new Promise((res) => setTimeout(res, wait));
        wait = Math.min(wait * 2, 2000);
      }
    })();
  }

  // a call on a port: after a rejoin, it waits until the port is open again and goes to the new one
  async _onPort(rec, name, args) {
    await rec.ready;
    if (rec.closed && !/\.close$/.test(name)) throw new Error('That port is closed.');
    return this.call(name, Object.assign({ port: rec.port }, args));
  }

  async _close(rec, name, args) {
    rec.gen++;
    this._drop(rec);
    return this.call(name, args || { port: rec.port });
  }

  async _audioOut(o = {}) {
    // a rate the port does not play (8 kHz camera sound, a 22050 Hz voice) is resampled to one it does, never passed through
    const from = Math.round(+o.rate || 24000), rate = outRate(from);
    const fit = from === rate ? (pcm) => pcm : resampler(from, rate);
    const rec = await this._open('audio.out', 'audio.out.open', { rate });
    const self = this;
    return {
      get id() { return rec.port; },
      rate,
      // text: the words this audio says (a streaming text-to-speech or speech-to-speech model knows them). The words of one
      // stretch of voice become the agent's own transcript line, as say() writes its text; audio with no words gets no line.
      write: (pcm, o = {}) => self._onPort(rec, 'audio.out.write', { pcm: b64(fit(pcm)), text: o.text ? String(o.text) : '' }),
      clear: () => self._onPort(rec, 'audio.out.clear', {}),
      close: () => self._close(rec, 'audio.out.close'),
    };
  }

  async _videoOut(o = {}) {
    if (o.codec === 'h264') return this._h264Out(o);
    const rec = await this._open('video.out', 'video.out.open', { width: o.width || 640, height: o.height || 360, fps: o.fps || 15 });
    const self = this;
    return {
      get id() { return rec.port; },
      // f: a JPEG Buffer, or {rgba, width, height}
      write: (f) => self._onPort(rec, 'video.out.write', Buffer.isBuffer(f) || f instanceof Uint8Array
        ? { jpeg: b64(f) }
        : { rgba: b64(f.rgba), w: f.width, h: f.height }),
      close: () => self._close(rec, 'video.out.close'),
    };
  }

  // An H.264 camera (core mode, joined with camera: 'h264'): write(au, ms) hands over one access unit (Annex B, one
  // picture) exactly as the encoder made it; it leaves with no re-encode. onKeyframe(fn): a viewer lost the picture,
  // ask the encoder for an IDR if it can (src/h264.js pipeCamera does this for a source). blur: 0 (No blur) by default,
  // so the camera consents to clear video; the room still decides (a hosted room with a password and its host present).
  // write() returns false for a picture that could not go out (the seat is moving to a new core, or the camera is opening
  // again there). onReopen(fn): the camera is open again on the seat that came back (ask the encoder for a keyframe).
  // live: the camera is on the air now.
  async _h264Out(o = {}) {
    if (!this.core || typeof this.t.writeAu !== 'function') throw new Error('An H.264 camera needs core mode: join with { core: true, camera: \'h264\' }.');
    const rec = await this._open('camera', 'camera.open', { blur: o.blur === undefined ? 0 : o.blur }, { closeName: 'camera.close' });
    const self = this;
    return {
      get id() { return rec.port; },
      get blur() { return rec.info.blur; },
      get live() { return !!rec.live && !rec.closed; },
      write: (au, ms) => (rec.live && !rec.closed ? self.t.writeAu(au, ms) : false),
      onKeyframe: (fn) => self.on('camera.keyframe', (d) => fn((d && d.why) || 'pli')),
      // onTune(fn): fn({ maxBitrate, maxFramerate, scaleDown }) when the room's send ladder moves this camera's step (bits per second, frames per second, 1 = full size).
      onTune: (fn) => self.on('camera.tune', (d) => fn(d || {})),
      onReopen: (fn) => { rec.reopened.add(fn); return () => rec.reopened.delete(fn); },
      stats: async () => { await rec.ready; return (await self.call('camera.stats')).stats; },
      close: () => self._close(rec, 'camera.close', {}),
    };
  }

  async _portIn(kind, o = {}, map) {
    const args = { ...o };
    if (kind === 'video.in' && (!args.as || args.as === 'track' || args.as === 'frames')) args.as = 'jpeg';   // out of the page: sampled frames
    const q = new Queue();
    const rec = await this._open(kind, kind + '.open', args, { q, map });
    const self = this;
    return {
      get id() { return rec.port; },
      get info() { return rec.info; },
      [Symbol.asyncIterator]() { return this; },
      next: () => q.next(),
      close: () => self._close(rec, kind + '.close'),
      return() { this.close().catch(() => {}); return Promise.resolve({ value: undefined, done: true }); },
    };
  }

  // The actions as JSON-schema tools for any LLM loop. run(name, input) performs one.
  // file: a path. o: startAt (seconds into the film), clear (pick "No blur" whenever the room offers it to a
  // rebroadcast's host, so viewers see the film clear where the room allows it), guard (default true: a film that
  // "ends" more than 8 s before its length is a spot the browser's decoder gave up on, and plays on past it).
  // Browser mode only: it drives the page's own Rebroadcast sheet.
  async _play(file, o = {}) {
    if (this.closed) throw new Error('This meeting is closed.');
    if (typeof this.t.playFile !== 'function') throw new Error('Playing a file to the Stage needs browser mode (join without { core: true }).');
    const path = await import('node:path');
    const fs = await import('node:fs');
    const abs = path.resolve(String(file || ''));
    if (!file || !fs.existsSync(abs)) throw new Error('No such file: ' + abs);
    const r = await this.t.playFile(abs, o);
    if (!r || r.ok === false) throw new Error((r && r.error) || 'The file did not start playing on the Stage.');
    const self = this;
    let last = { pos: r.pos || 0, len: r.len || 0, skips: 0 }, misses = 0;
    if (this._play_end) this._play_end('replaced');
    let resolveEnd;
    const ended = new Promise((res) => { resolveEnd = res; });
    let done = false;
    const finish = (why) => {
      if (done) return;
      done = true;
      clearInterval(t); if (self._play_end === finish) self._play_end = null;
      const out = { file: abs, pos: last.pos, len: last.len, skips: last.skips, early: last.len > 0 && last.pos < last.len - 8, why };
      self._event({ type: 'played', data: out });
      resolveEnd(out);
    };
    let ticking = false;
    const t = setInterval(async () => {
      if (ticking) return;
      ticking = true;
      try {
        if (self.closed) return finish('closed');
        let st = null;
        try { st = await self.t.playing(); misses = 0; } catch (e) { if (++misses >= 6) return finish('page'); return; }   // a page mid-load answers again soon
        if (!st || !st.playing) return finish(last.len > 0 && last.pos >= last.len - 8 ? 'ended' : 'stopped');   // the page resets a stopped element to 0
        last = { pos: st.pos, len: st.len, skips: st.skips };
        if (o.clear) await self.t.pickClear().catch(() => {});
      } finally { ticking = false; }
    }, 500);
    this._play_end = finish;
    return { file: abs, pos: r.pos || 0, len: r.len || 0, ended };
  }

  // What is playing on the Stage now: { pos, len, paused, skips, trace } or null.
  async _playing() {
    if (typeof this.t.playing !== 'function') return null;
    const st = await this.t.playing();
    return st && st.playing ? { pos: st.pos, len: st.len, paused: st.paused, skips: st.skips, trace: st.trace } : null;
  }

  async _stopPlaying() {
    if (typeof this.t.stopPlaying !== 'function') throw new Error('Nothing is playing on the Stage.');
    const r = await this.t.stopPlaying();
    if (!r || r.ok === false) throw new Error((r && r.error) || 'Nothing is playing on the Stage.');
    return r;
  }

  tools() { return toolsFor(this); }

  _end() {
    if (this.closed) return this._closing || Promise.resolve();
    this.closed = true;
    for (const q of this.queues) q.end();
    for (const p of this.held) { p.closed = true; if (p.q) p.q.end(); }
    this.held.clear();
    if (this._play_end) this._play_end('closed');
    this._settleSays('closed');
    this.queues.clear(); this.ports.clear();
    this._closing = Promise.resolve().then(() => this.t.close()).catch(() => {});
    return this._closing;
  }
  close() { return this._end(); }
}

function toolsFor(meet) {
  const T = (name, description, properties, required, run) => ({ name, description, input_schema: { type: 'object', properties, required: required || [] }, run });
  return [
    T('send_chat', 'Post one line to the meeting chat. Slow mode may hold it a few seconds.', { text: { type: 'string' } }, ['text'], (i) => meet.chat(i.text)),
    T('say_aloud', 'Say a sentence aloud in the meeting.', { text: { type: 'string' } }, ['text'], (i) => meet.say(i.text)),
    T('raise_hand', 'Raise or lower the agent’s hand.', { up: { type: 'boolean' } }, ['up'], (i) => meet.hand(i.up)),
    T('ask_for_stage', 'Ask to step onto the Stage.', {}, [], () => meet.stage.ask()),
    T('leave_stage', 'Step off the Stage.', {}, [], () => meet.stage.leave()),
    T('run_app', 'Run a meeting app by its id (only where the room lets this seat).', { id: { type: 'string' } }, ['id'], (i) => meet.app.run(i.id)),
    T('stop_app', 'Stop the running meeting app.', {}, [], () => meet.app.stop()),
    T('next_agenda_item', 'Move the agenda to its next item (only where the room lets this seat).', {}, [], () => meet.agenda.next()),
    T('list_people', 'List who is in the meeting.', {}, [], () => meet.people()),
  ];
}
