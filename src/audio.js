// PCM16 mono to a WAV file (what the page's say action plays).
export function toWav(pcm, rate) {
  const samples = pcm instanceof Int16Array ? pcm : new Int16Array(pcm.buffer || pcm);
  const r = Math.round(rate || 24000);
  const data = samples.length * 2;
  const buf = Buffer.alloc(44 + data);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + data, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(r, 24); buf.writeUInt32LE(r * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(data, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], 44 + i * 2);
  return buf;
}

// Float32 samples (-1..1) to PCM16.
export function toPcm16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(f32[i] * 32767)));
  return out;
}

// The rates a seat's audio.out port plays (the meeting page's contract). Any other rate is resampled here before it
// is written, so 8 kHz camera sound or a 22050 Hz voice plays at its own speed and pitch, never at the port's rate.
export const OUT_RATES = [16000, 24000, 48000];
export function outRate(rate) { const r = Math.round(+rate || 24000); return OUT_RATES.includes(r) ? r : r > 24000 ? 48000 : 24000; }

// A streaming linear resampler, PCM16 mono: feed it pieces in order; it carries its place across them, so pieces join
// with no click and the total length is the source's duration at the new rate.
export function resampler(from, to) {
  const step = from / to;
  let prev = null, pos = 0;
  return (chunk) => {
    const src = chunk instanceof Int16Array ? chunk : new Int16Array(chunk.buffer || chunk);
    if (!src.length) return new Int16Array(0);
    const n = src.length + (prev === null ? 0 : 1);
    const at = (i) => (prev === null ? src[i] : i === 0 ? prev : src[i - 1]);
    const out = new Int16Array(Math.max(0, Math.ceil((n - 1 - pos) / step) + 1));
    let k = 0;
    while (pos < n - 1 && k < out.length) {
      const i = Math.floor(pos), f = pos - i;
      out[k++] = Math.round(at(i) * (1 - f) + at(i + 1) * f);
      pos += step;
    }
    pos -= n - 1;
    prev = src[src.length - 1];
    return out.subarray(0, k);
  };
}
