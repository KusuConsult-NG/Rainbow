// The PNG reader the burn-scar area is counted with. What must hold: every
// row filter decodes to the pixels that were encoded, only the first channel
// is returned, and anything it was not written for is refused, not misread.
import { describe, expect, it } from 'vitest';

import { png } from '@/test/png-encode';
import { readPngChannel } from './png';

describe('readPngChannel', () => {
  it('decodes every row filter back to the pixels encoded', () => {
    // Class values as the burn-scar raster has them, 255 = hidden by cloud.
    const rows = [
      [0, 1, 2, 3, 4],
      [255, 4, 3, 2, 1],
      [1, 1, 255, 0, 0],
      [2, 0, 4, 255, 3],
      [4, 4, 4, 4, 4],
    ];
    const r = readPngChannel(png(5, rows, 1, 0, [0, 1, 2, 3, 4]));
    expect([r.width, r.height]).toEqual([5, 5]);
    expect(Array.from(r.values)).toEqual(rows.flat());
  });

  it('returns only the first channel of a grey + alpha or RGBA image', () => {
    const ga = readPngChannel(png(2, [[7, 255, 9, 0]], 2, 4, [4]));
    expect(Array.from(ga.values)).toEqual([7, 9]);
    const rgba = readPngChannel(png(2, [[10, 20, 30, 255, 40, 50, 60, 255]], 4, 6, [1]));
    expect(Array.from(rgba.values)).toEqual([10, 40]);
  });

  it('refuses what it was not written for, rather than misreading it', () => {
    expect(() => readPngChannel(Buffer.from('{"error":"quota"}'))).toThrow('not a PNG');
    expect(() => readPngChannel(png(1, [[1, 2]], 2, 0, [0], 16))).toThrow('bit depth 16');
    expect(() => readPngChannel(png(1, [[1]], 1, 3, [0]))).toThrow('colour type 3');
    expect(() => readPngChannel(png(1, [[1]], 1, 0, [0], 8, 1))).toThrow('interlaced');
  });

  it('reads any channel asked for, and refuses one the image does not have', () => {
    const rgb = png(2, [[10, 20, 30, 40, 50, 60]], 3, 2, [0]);
    expect(Array.from(readPngChannel(rgb, 1).values)).toEqual([20, 50]);
    expect(Array.from(readPngChannel(rgb, 2).values)).toEqual([30, 60]);
    expect(() => readPngChannel(rgb, 3)).toThrow('channel 3 does not exist');
  });
});
