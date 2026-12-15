// Streaming RIFF/WAVE (and RF64) PCM decoder for the track analysis worker, which has no
// decodeAudioData: integer PCM (8-bit unsigned, 16/24/32-bit signed) and IEEE float
// (32/64-bit), plain or WAVE_FORMAT_EXTENSIBLE. Bytes go in as they arrive; planar
// Float32 frames come out.

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
/** Largest non-data chunk buffered while looking for `data` (LIST / bext / cover art). */
const MAX_HEADER_CHUNK = 16 * 1024 * 1024;

export interface WavFormat {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  float: boolean;
  /** Bytes of PCM in the data chunk, when the header states it (null: to EOF). */
  dataBytes: number | null;
}

export interface PcmChunk {
  channelData: Float32Array[];
  frames: number;
}

const ascii = (b: Uint8Array, at: number) => String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);

export class WavStreamDecoder {
  format: WavFormat | null = null;
  private pending: Uint8Array = new Uint8Array(0);
  private headerDone = false;
  private remaining = Infinity;
  private rf64DataSize: number | null = null;

  /** Append bytes; returns the frames they completed (none until the header is parsed). */
  push(bytes: Uint8Array): PcmChunk | null {
    this.pending = this.pending.length === 0 ? bytes : concat(this.pending, bytes);
    if (!this.headerDone && !this.parseHeader()) return null;
    return this.drain();
  }

  private parseHeader(): boolean {
    const b = this.pending;
    if (b.length < 12) return false;
    const riff = ascii(b, 0);
    if ((riff !== 'RIFF' && riff !== 'RF64') || ascii(b, 8) !== 'WAVE') throw new Error('Not a WAVE file');
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let pos = 12;
    let fmt: Omit<WavFormat, 'dataBytes'> | null = null;
    for (;;) {
      if (pos + 8 > b.length) return false;
      const id = ascii(b, pos);
      const size = view.getUint32(pos + 4, true);
      if (id === 'data') {
        if (!fmt) throw new Error('WAVE data before fmt');
        const declared = size === 0xffffffff ? this.rf64DataSize : size;
        this.format = { ...fmt, dataBytes: declared && declared > 0 ? declared : null };
        this.remaining = this.format.dataBytes ?? Infinity;
        this.pending = b.subarray(pos + 8);
        this.headerDone = true;
        return true;
      }
      if (size > MAX_HEADER_CHUNK) throw new Error(`WAVE chunk ${id} too large`);
      if (pos + 8 + size > b.length) return false;
      if (id === 'fmt ') fmt = parseFmt(new DataView(b.buffer, b.byteOffset + pos + 8, size));
      if (id === 'ds64' && size >= 16) {
        this.rf64DataSize = view.getUint32(pos + 16, true) + view.getUint32(pos + 20, true) * 2 ** 32;
      }
      pos += 8 + size + (size & 1);
    }
  }

  private drain(): PcmChunk | null {
    const f = this.format!;
    const bytesPerFrame = (f.bitsPerSample / 8) * f.channels;
    const usable = Math.min(this.pending.length, this.remaining);
    const frames = Math.floor(usable / bytesPerFrame);
    if (frames <= 0) return null;
    const take = frames * bytesPerFrame;
    const data = this.pending.subarray(0, take);
    this.pending = this.pending.subarray(take);
    this.remaining -= take;
    return { channelData: deinterleave(data, f, frames), frames };
  }
}

function parseFmt(view: DataView): Omit<WavFormat, 'dataBytes'> {
  let tag = view.getUint16(0, true);
  const channels = view.getUint16(2, true);
  const sampleRate = view.getUint32(4, true);
  const bitsPerSample = view.getUint16(14, true);
  if (tag === WAVE_FORMAT_EXTENSIBLE && view.byteLength >= 26) tag = view.getUint16(24, true);
  const float = tag === WAVE_FORMAT_IEEE_FLOAT;
  if (tag !== WAVE_FORMAT_PCM && !float) throw new Error(`Unsupported WAVE format ${tag}`);
  const ok = float ? bitsPerSample === 32 || bitsPerSample === 64 : [8, 16, 24, 32].includes(bitsPerSample);
  if (!ok || channels < 1 || sampleRate < 1) throw new Error(`Unsupported WAVE layout (${bitsPerSample}-bit, ${channels} ch)`);
  return { channels, sampleRate, bitsPerSample, float };
}

function deinterleave(data: Uint8Array, f: WavFormat, frames: number): Float32Array[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = Array.from({ length: f.channels }, () => new Float32Array(frames));
  const bytes = f.bitsPerSample / 8;
  let pos = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < f.channels; c++, pos += bytes) {
      let v: number;
      if (f.float) v = bytes === 4 ? view.getFloat32(pos, true) : view.getFloat64(pos, true);
      else if (bytes === 2) v = view.getInt16(pos, true) / 32768;
      else if (bytes === 3) v = ((view.getUint8(pos) | (view.getUint8(pos + 1) << 8) | (view.getInt8(pos + 2) << 16))) / 8388608;
      else if (bytes === 4) v = view.getInt32(pos, true) / 2147483648;
      else v = (view.getUint8(pos) - 128) / 128;
      out[c]![i] = v;
    }
  }
  return out;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
