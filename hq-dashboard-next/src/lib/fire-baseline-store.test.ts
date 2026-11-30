// Reading the baseline from disk. Missing or malformed must read as "no
// baseline, and why", never as an empty baseline that would make every night
// fire look unprecedented.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { loadFireBaseline } from './fire-baseline-store';

const dir = mkdtempSync(join(tmpdir(), 'baseline-'));
const put = (name: string, text: string) => {
  writeFileSync(join(dir, name), text);
  return name;
};

describe('loadFireBaseline', () => {
  it('says there is no baseline yet, and how to build one, when the file is missing', () => {
    const r = loadFireBaseline('absent.json', dir);
    expect(r.baseline).toBeNull();
    expect(r.problem).toContain('npm run fire-baseline');
  });

  it('refuses a file that is not JSON, or not a version 1 baseline', () => {
    expect(loadFireBaseline(put('bad.json', '{nope'), dir).problem).toContain('not valid JSON');
    expect(loadFireBaseline(put('v2.json', '{"version":2,"years":[2024],"wards":{}}'), dir).problem).toContain('not a version 1');
    expect(loadFireBaseline(put('empty.json', '{"version":1,"years":[],"wards":{}}'), dir).baseline).toBeNull();
  });

  it('reads a well-formed baseline', () => {
    const r = loadFireBaseline(put('ok.json', '{"version":1,"years":[2024,2025],"wards":{},"lgas":{}}'), dir);
    expect(r.problem).toBeNull();
    expect(r.baseline?.years).toEqual([2024, 2025]);
  });
});
