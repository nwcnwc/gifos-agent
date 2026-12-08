// examples/security-camera.mjs and the Pi camera module. Two rules, both from a live channel that turned upside down
// (12-07): a run that only does an errand (--unlist) never starts the camera, and the Pi 5 line turns pictures in
// ffmpeg, never with the sensor's flips. libcamera clears the sensor's HFLIP/VFLIP for every process that starts a
// camera manager (CameraSensor init, "native Bayer order"), even one that fails to get the busy camera, so a second
// rpicam-vid for a few hundred ms turned the running channel 180 degrees, colours off, until a restart.
// Fake rpicam-vid / ffmpeg on PATH record their arguments; the site is a local signed fake core (any action ok, a joined
// seat), served over http, so the example joins, then starts (or must not start) its camera.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { signSite, testKey } from './signed-site.js';
import { CORE_MODE } from '../../src/flags.js';

const EXAMPLE = fileURLToPath(new URL('../../examples/security-camera.mjs', import.meta.url));
const gate = { skip: !CORE_MODE && !process.env.GIFOS_CORE_MODE && 'core mode is off (src/flags.js CORE_MODE)' };
const KEY = testKey();
// tvActions false: a live release with no tv.* actions yet (the 12-07 case: the refusal, then the camera came up)
const fakeCore = (tvActions) => `
module.exports = {
  async loadSite(origin, o) { const r = await o.fetch(origin + '/js/core/files.json'); return { files: JSON.parse(await r.text()) }; },
  createMeeting(opts) {
    const agent = { version: 1, on() {}, async call(name, a) {
      if (name === 'state') return { ok: true, state: { joined: true } };
      if (/^tv\\./.test(name) && !${tvActions}) return { ok: false, error: 'No such action: ' + name };
      if (name === 'video.out.open') return { ok: true, port: 'p1', blur: a && a.blur };
      return { ok: true };
    } };
    return { agent: () => agent, camera() { return { track: {}, write() {}, onKeyframe() {}, stats: () => ({ frames: 0 }), close() {} }; }, async close() {} };
  },
};`;
async function site(tvActions) {
  const files = signSite({ 'js/core/node.js': fakeCore(tvActions), 'js/core/files.json': JSON.stringify({ core: [], nodeMedia: { host: 'x.js', plane: 'y.js', video: 'z.js', h264: 'w.js' } }) }, KEY);
  const srv = http.createServer((q, s) => { const p = new URL(q.url, 'http://x').pathname; if (p in files) { s.writeHead(200); s.end(files[p]); } else { s.writeHead(404); s.end(); } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: 'http://127.0.0.1:' + srv.address().port, close: () => { srv.close(); srv.closeAllConnections(); } };
}

function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gifos-camex-'));
  const log = path.join(dir, 'calls.log');
  for (const name of ['rpicam-vid', 'ffmpeg']) {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\nexec cat > /dev/null\n`, { mode: 0o755 });
  }
  return { dir, log, calls: () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean); } catch (e) { return []; } } };
}

// run the example until it exits, or until `until(calls)` holds, or `ms` pass; then stop it
function run(r, siteUrl, args, { until = () => false, ms = 20000 } = {}) {
  return new Promise((resolve) => {
    const state = path.join(r.dir, 'state');
    const child = spawn(process.execPath, [EXAMPLE, 'camex-test', '--cast', '--name', "Test cam (Test's camera)",
      '--site', siteUrl, '--core-key', KEY.pub, '--state', state, '--camera', 'pi5', ...args], {
      env: { ...process.env, PATH: r.dir + path.delimiter + process.env.PATH, GIFOS_CORE_MODE: '1', GIFOS_HOST_PASSWORD: 'not-a-real-password' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const t0 = Date.now();
    const tick = setInterval(() => {
      if (until(r.calls()) || Date.now() - t0 > ms) { clearInterval(tick); child.kill('SIGKILL'); }
    }, 100);
    child.on('exit', (code) => { clearInterval(tick); resolve({ code, out }); });
  });
}

test('--unlist is an errand: the camera (rpicam-vid, ffmpeg) is never started, with or without tv actions in the core', gate, async (t) => {
  for (const tv of [true, false]) {
    const s = await site(tv), r = rig();
    t.after(s.close);   // also when an assert below fails: an open server would keep the run alive
    const { code, out } = await run(r, s.url, ['--unlist', '--rotate', '180']);
    await new Promise((res) => setTimeout(res, 300));   // a pipe started just before the exit still gets to log
    assert.deepEqual(r.calls().filter((l) => !/ -version$/.test(l)), [], 'tv ' + tv + ': an --unlist run opened the camera: ' + r.calls().join(' | ') + '\n' + out);
    assert.equal(code, tv ? 0 : 1, 'tv ' + tv + ': exit ' + code + '\n' + out);
  }
});

test('Pi 5 line, --rotate 180: rpicam-vid gets no sensor flips, ffmpeg turns the picture (-vf hflip,vflip)', gate, async (t) => {
  const s = await site(true), r = rig();
  t.after(s.close);
  await run(r, s.url, ['--rotate', '180'], { until: (c) => c.filter((l) => !/ -version$/.test(l)).length >= 2 });
  const cam = r.calls().find((l) => l.startsWith('rpicam-vid ')), enc = r.calls().find((l) => l.startsWith('ffmpeg ') && !/ -version$/.test(l));
  assert.ok(cam && enc, 'the Pi 5 line did not start: ' + r.calls().join(' | '));
  assert.doesNotMatch(cam, /--hflip|--vflip|--rotation/);
  assert.match(enc, / -vf hflip,vflip /);
  assert.ok(enc.indexOf(' -vf ') > enc.indexOf(' -i - ') && enc.indexOf(' -vf ') < enc.indexOf(' -c:v libx264'), 'the filter sits between input and encoder');
});

test('Pi 5 line, --hflip alone / --vflip alone / no flips', gate, async (t) => {
  const s = await site(true);
  t.after(s.close);
  for (const [args, vf] of [[['--hflip'], 'hflip'], [['--vflip'], 'vflip'], [[], null]]) {
    const r = rig();
    await run(r, s.url, args, { until: (c) => c.filter((l) => !/ -version$/.test(l)).length >= 2 });
    const cam = r.calls().find((l) => l.startsWith('rpicam-vid ')), enc = r.calls().find((l) => l.startsWith('ffmpeg ') && !/ -version$/.test(l));
    assert.ok(cam && enc, args.join(' ') + ': the Pi 5 line did not start');
    assert.doesNotMatch(cam, /--hflip|--vflip/);
    if (vf) assert.match(enc, new RegExp(' -vf ' + vf + ' ')); else assert.doesNotMatch(enc, / -vf /);
  }
});
