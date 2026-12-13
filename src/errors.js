// Errors that say what they are. join() and joinCore reject with an Error whose `code` is one of these strings; the
// message stays the human sentence. A caller that must choose between the core and a browser reads the code, never the
// message: only 'core-unavailable' means "this host or site cannot run the core" (join() says so: pass { core: false } for a browser); every other code is
// the same on either path. README.md "Error codes" lists them all.
export const CODES = Object.freeze({
  password: 'the room asks for a password',
  full: 'the room stayed full to the time-out and this seat holds no right the door admits',
  left: 'the page left the meeting (the error carries .reason)',
  timeout: 'the meeting did not seat the agent in time',
  'core-unavailable': 'this host or site cannot run the core (no signed core at the site, signature refused, old core, unsupported Node, missing media module, core never started)',
  'site-unreachable': 'the site could not be read (network)',
  'browser-unavailable': 'no browser to drive (browser mode)',
  'page-not-ready': 'the page never offered its agent API (browser mode)',
  'invalid-option': 'a join option or the agent name is not valid',
  'not-on-core': 'a method that needs the browser seat (the Stage file player) was called on a core seat; join with { core: false }',
  'lock-failed': 'the hosted room password could not be set',
  closed: 'the meeting is closed',
  'page-error': 'the meeting page refused or failed an action',
});

export function coded(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}
