/**
 * Reading the seasonal fire baseline from disk, on the server.
 *
 * The baseline is built once, by whoever holds the FIRMS key
 * (`npm run fire-baseline`, docs/FIRE_BASELINE.md), and committed as
 * src/data/fire-baseline.json. It is a few hundred KB, read only by the
 * advisory step after each fire fetch, so it is read from disk rather than
 * imported: an import would put it in a bundle, and a build without the file
 * (every build until it is first committed) would fail.
 *
 * Missing or malformed, the answer is "no baseline", with the reason, never
 * an empty baseline: an empty one would make every night fire look
 * unprecedented, and every one would become an advisory.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { FireBaseline } from './fire-baseline';

export const FIRE_BASELINE_FILE = join('src', 'data', 'fire-baseline.json');

export interface BaselineLoad {
  baseline: FireBaseline | null;
  /** Why there is none, in words HQ's freshness panel can show. */
  problem: string | null;
}

/** The baseline, or why there is none. `file` is relative to the console's root. */
export function loadFireBaseline(file: string = FIRE_BASELINE_FILE, root: string = process.cwd()): BaselineLoad {
  let text: string;
  try {
    text = readFileSync(join(root, file), 'utf8');
  } catch {
    return {
      baseline: null,
      problem: 'no fire baseline yet: run `npm run fire-baseline` once (docs/FIRE_BASELINE.md)',
    };
  }
  try {
    const b = JSON.parse(text) as FireBaseline;
    const fine =
      b?.version === 1 &&
      Array.isArray(b.years) &&
      b.years.length > 0 &&
      b.years.every((y) => Number.isInteger(y)) &&
      typeof b.wards === 'object' &&
      b.wards !== null;
    return fine
      ? { baseline: b, problem: null }
      : { baseline: null, problem: `${file} is not a version 1 fire baseline; rebuild it` };
  } catch {
    return { baseline: null, problem: `${file} is not valid JSON; rebuild it` };
  }
}
