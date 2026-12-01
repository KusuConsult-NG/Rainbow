/**
 * A minimal PNG reader: one channel of an 8-bit, non-interlaced PNG.
 * (The 3D incident view also reads the terrain this way: elevation comes as
 * two channels, high byte and low byte; see lib/scene-3d.ts.)
 *
 * Enough for one job: reading the burn-severity class raster that the
 * Copernicus Process API returns (lib/burn-scar.ts, DNBR_CLASS_EVALSCRIPT),
 * so the burned area is counted from the pixels on our own server. Node's
 * zlib does the inflating; this does the chunks and the per-row filters.
 *
 * Anything it was not written for (16-bit, palette, interlaced) is refused
 * with the reason, never read wrongly.
 */

import { inflateSync } from 'node:zlib';

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
/** Channels per pixel by PNG colour type. Palette (3) is not supported. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

export interface Raster {
  width: number;
  height: number;
  /** The chosen channel (the first by default) of every pixel, row by row. */
  values: Uint8Array;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

export function readPngChannel(buf: Uint8Array, channel = 0): Raster {
  if (buf.length < 8 || SIGNATURE.some((b, i) => buf[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  let width = 0;
  let height = 0;
  let channels = 0;
  const idat: Uint8Array[] = [];
  for (let at = 8; at + 8 <= buf.length; ) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(buf[at + 4], buf[at + 5], buf[at + 6], buf[at + 7]);
    const data = buf.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      const depth = data[8];
      const colour = data[9];
      const interlace = data[12];
      if (depth !== 8) throw new Error(`PNG bit depth ${depth} is not supported (8 only)`);
      if (!(colour in CHANNELS)) throw new Error(`PNG colour type ${colour} is not supported`);
      if (interlace !== 0) throw new Error('interlaced PNG is not supported');
      channels = CHANNELS[colour];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + length;
  }
  if (!width || !height || !channels) throw new Error('PNG has no header');
  if (!Number.isInteger(channel) || channel < 0 || channel >= channels) {
    throw new Error(`PNG has ${channels} channel(s); channel ${channel} does not exist`);
  }

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) throw new Error('PNG data is shorter than its header says');

  const values = new Uint8Array(width * height);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = new Uint8Array(stride);
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? row[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) v += paeth(a, b, c);
      else if (filter !== 0) throw new Error(`unknown PNG row filter ${filter}`);
      row[x] = v & 0xff;
    }
    for (let x = 0; x < width; x += 1) values[y * width + x] = row[x * channels + channel];
    prev = row;
  }
  return { width, height, values };
}
