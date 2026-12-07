// A core seat's first start runs the live release's signed folder (/versions/<latest>/), not the site root (the edge build,
// which need not match the release's signature); the root only when there is no release folder, or with edge: true.
import test from 'node:test';
import assert from 'node:assert/strict';
import { coreTransport, Meeting } from '../../src/index.js';
import { signSite, testKey } from './signed-site.js';
import { CORE_MODE } from '../../src/flags.js';

const gate = { skip: !CORE_MODE && 'core mode is off (src/flags.js CORE_MODE)' };
const KEY = testKey();

// The host reads files.json at the site root URL, as js/core/node.js loadSite does (the signed bytes come from the folder).
const HOST = (tag) => `
module.exports = {
  async loadSite(origin, o) { const r = await o.fetch(new URL('/js/core/files.json', origin).href); return { id: '${tag}', files: await r.json() }; },
  createMeeting(opts) {
    const agent = { version: 1, on() {}, async call(name) {
      if (name === 'state') return { ok: true, state: { joined: true, tag: '${tag}', release: opts.release } };
      if (name === 'leave') return { ok: true };
      return { ok: false, error: 'No such action: ' + name + '.' };
    } };
    return { agent: () => agent, async close() {} };
  },
};`;

function fakeFetch(files) {
  const seen = [];
  const f = async (url) => {
    const p = new URL(url).pathname;
    seen.push(p);
    if (!(p in files)) return { ok: false, status: 404, json: async () => ({}), text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
    return { ok: true, status: 200, json: async () => JSON.parse(files[p]), text: async () => files[p], arrayBuffer: async () => new TextEncoder().encode(files[p]).buffer };
  };
  f.seen = seen;
  return f;
}
// The site: root = edge build whose files.json was changed after signing (as on the live site 12-07); /versions/0.9.28.5/ = the
// signed release, intact.
function site({ withRelease = true, withVersion = true } = {}) {
  const rel = signSite({ 'js/core/node.js': HOST('release'), 'js/core/files.json': '{"core":[]}' }, KEY, { build: '0.9.28.5' });
  const root = signSite({ 'js/core/node.js': HOST('edge'), 'js/core/files.json': '{"core":[]}' }, KEY, { build: '0.9.28.5' });
  root['/js/core/files.json'] = '{"core":[],"edge":["js/ear-mode.js"]}';   // changed after the sign
  const files = { ...root };
  if (withRelease) for (const [p, t] of Object.entries(rel)) files['/versions/0.9.28.5' + p] = t;
  if (withVersion) files['/version.json'] = JSON.stringify({ latest: '0.9.28.5', latestMeetFloor: '0.9.28.5' });
  return files;
}

test('core live: the first start runs the live release folder, so an edge root that differs from its signature does not stop the seat', gate, async () => {
  const fetch = fakeFetch(site());
  const t = await coreTransport('https://example.test/run.html#room=abc&agent=1', { name: 'Ada', fetch, coreKeys: [KEY.pub], noWebrtc: true });
  const meet = new Meeting(t);
  await t.ready(2000);
  const st = await meet.state();
  assert.equal(st.tag, 'release', 'the release folder\'s host runs');
  assert.equal(t.build, '0.9.28.5');
  assert.ok(fetch.seen.includes('/versions/0.9.28.5/js/core/core.sig.json'), 'the release folder\'s signed list was read');
  assert.ok(!fetch.seen.includes('/js/core/files.json'), 'the edge root\'s files were never fetched');
  await meet.leave();
});

test('core live: no release folder -> the root (a site with no archive); its changed file still stops the join', gate, async () => {
  const fetch = fakeFetch(site({ withRelease: false }));
  await assert.rejects(coreTransport('https://example.test/run.html#room=abc&agent=1', { name: 'Ada', fetch, coreKeys: [KEY.pub], noWebrtc: true }),
    /changed after GifOS signed it \(js\/core\/files\.json\)/);
});

test('core live: no version.json -> the root, as before', gate, async () => {
  const files = site({ withRelease: false, withVersion: false });
  const sig = signSite({ 'js/core/node.js': HOST('edge'), 'js/core/files.json': '{"core":[]}' }, KEY, { build: '0.9.28.5' });
  const fetch = fakeFetch({ ...files, ...sig });
  const t = await coreTransport('https://example.test/run.html#room=abc&agent=1', { name: 'Ada', fetch, coreKeys: [KEY.pub], noWebrtc: true });
  const meet = new Meeting(t);
  await t.ready(2000);
  assert.equal((await meet.state()).tag, 'edge');
  await meet.leave();
});

test('core live: edge: true starts on the root even when a release folder is there', gate, async () => {
  const fetch = fakeFetch(site());
  await assert.rejects(coreTransport('https://example.test/run.html#room=abc&agent=1', { name: 'Ada', fetch, coreKeys: [KEY.pub], noWebrtc: true, edge: true }),
    /changed after GifOS signed it \(js\/core\/files\.json\)/);
});
