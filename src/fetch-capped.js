// A body read with a cap and a deadline, for everything this SDK fetches from a meeting site (the signed core, its list,
// version.json). The cap is applied while the bytes arrive, so an endless or huge answer is cut off before it is held;
// the deadline (one per request, the body included) ends an answer that trickles in.
export const FETCH_MS = 60 * 1000;   // one request and its whole body; a core file is at most 8 MB

export class TooBig extends Error {}

export function deadline(ms = FETCH_MS) { return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined; }

// -> Buffer of the body, or throws TooBig past cap bytes (the rest is never read)
export async function readCapped(r, cap) {
  const len = +((r.headers && typeof r.headers.get === 'function' && r.headers.get('content-length')) || 0);
  if (len > cap) { try { await r.body?.cancel(); } catch (e) {} throw new TooBig('larger than ' + cap + ' bytes'); }
  if (!r.body || typeof r.body.getReader !== 'function') {   // a fetch stand-in with no stream (tests)
    const b = Buffer.from(await r.arrayBuffer());
    if (b.length > cap) throw new TooBig('larger than ' + cap + ' bytes');
    return b;
  }
  const reader = r.body.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > cap) { try { await reader.cancel(); } catch (e) {} throw new TooBig('larger than ' + cap + ' bytes'); }
    parts.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(parts, n);
}
