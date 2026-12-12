import { coded } from './errors.js';
// ERROR CODES (src/errors.js). join() and the core transport reject with Error.code set to one of: password, full, left,
// timeout, core-unavailable, site-unreachable, browser-unavailable, page-not-ready, invalid-option, lock-failed; and
// Meeting.call with closed or page-error. Only core-unavailable means "the core cannot run on this host or site". The
// table is in README.md "Error codes".
// The gifosAgent v1 contract, as the meeting page (js/meet-agent.js) speaks it.
// The page holds all the logic; this file only names what crosses the wire.

export const PROTOCOL = 1;

// Events, page -> agent.
export const EVENTS = [
  'joined', 'progress', 'password', 'full', 'people', 'speaking', 'line', 'stage', 'agenda',
  'hand', 'video', 'app', 'host', 'left', 'mode',
  // core mode: the seat came back in a new core process (an update, a freeze resume): { reason, from, to }
  'rejoined',
  // port traffic
  'say.done', 'audio.in.frame', 'video.in.frame', 'port.closed',
];

// Actions, agent -> page. Each answers {ok:true, ...} or {ok:false, error:'<a sentence a person can read>'}.
export const ACTIONS = [
  'state', 'people', 'lines', 'rights', 'credentials',
  'say', 'say.stop', 'chat', 'hand', 'mic', 'stage.ask', 'stage.leave',
  'app.run', 'app.stop', 'app.room', 'app.data', 'agenda.next', 'agenda.set', 'profile', 'leave',
  'audio.out.open', 'audio.out.write', 'audio.out.clear', 'audio.out.close',
  'audio.in.open', 'audio.in.close',
  'video.in.open', 'video.in.close',
  'video.out.open', 'video.out.write', 'video.out.close',
  'tv.list', 'tv.unlist', 'tv.state',
];

// A name must say whose agent it is: "Ada (Sam's assistant)". A bare "Sam" is refused.
export function agentName(name, owner) {
  const n = String(name || '').replace(/\s+/g, ' ').trim();
  if (!n) throw coded('invalid-option', 'Give the agent a name, such as "Ada (Sam\'s assistant)".');
  if (/\([^()]*\S[^()]*\)\s*$/.test(n)) return n.slice(0, 40);
  const o = String(owner || '').replace(/\s+/g, ' ').trim();
  if (o) return (n + ' (' + o + '’s assistant)').slice(0, 40);
  throw coded('invalid-option', 'The name must say whose agent it is, such as "' + n + ' (Sam\'s assistant)", or pass { owner: "Sam" }.');
}

// What a lines() filter keeps. trusted: the speaker's own engine or a line this page trusts (never 'unchecked' or
// 'distrusted': captions are self-reported, so an unchecked line is a claim, not a fact).
export function lineMatches(line, f = {}) {
  if (!line || line.final === false) return false;
  if (f.kinds && f.kinds.indexOf(line.kind) < 0) return false;
  if (!f.kinds && (line.kind === 'spoken' || line.kind === 'system')) return false;   // never its own words back
  if (line.mine) return false;
  if (f.toMe && !line.toMe) return false;
  if (f.fromAdmin && !line.fromAdmin) return false;
  if (f.trusted && line.kind !== 'chat' && !(line.trust === 'own' || line.trust === 'trusted')) return false;
  return true;
}
