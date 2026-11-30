/**
 * Build the seasonal fire baseline from the NASA FIRMS archive. Run it once.
 *
 *   cd hq-dashboard-next
 *   FIRMS_MAP_KEY=<your key> npm run fire-baseline
 *
 * It downloads every VIIRS fire detection over Plateau for the baseline years
 * (by default the last seven whole years the archive covers), from S-NPP and
 * NOAA-20, five days per request, and writes:
 *
 *   src/data/fire-baseline.json          the counts (lib/fire-baseline.ts says what they are)
 *   src/data/fire-baseline.summary.txt   a plain report to read before trusting it
 *
 * It makes about 1,030 requests and takes under an hour, almost all of it the
 * pause between requests that keeps well inside the key's limit (5000
 * transactions per 10 minutes, a five-day request possibly counting as five).
 * Every response is cached under .fire-history/ as it arrives, so if it stops
 * (network, laptop lid, Ctrl-C) run the same command again and it carries on.
 *
 * It refuses to write the baseline while any request is still failing: a
 * missing five days would read as five days with no fires, which is exactly
 * the wrong thing for a baseline to believe.
 *
 * Options:
 *   --from 2019 --to 2025   the years (whole years only)
 *   --sources VIIRS_SNPP_SP,VIIRS_NOAA20_SP
 *   --plan                  say what it would download, without a key
 *   --pace-ms 1500          the pause between requests
 *   --cache DIR  --out FILE --base-url URL --retry-ms N (for testing against a stand-in)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { buildBaseline, weekHistory, type BaselineDetection, type FireBaseline } from '../src/lib/fire-baseline';
import { PLATEAU_BBOX, placeInPlateau } from '../src/lib/fire-place';
import {
  FIRMS_ARCHIVE_SOURCES,
  firmsAreaUrl,
  parseFirmsCsv,
  redactKey,
  type FirmsArchiveSource,
} from '../src/lib/fires';

// ---------------------------------------------------------------- arguments

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const KEY = (process.env.FIRMS_MAP_KEY ?? '').trim();
const PLAN_ONLY = flag('plan');
const BASE = arg('base-url') ?? 'https://firms.modaps.eosdis.nasa.gov';
const PACE_MS = Number(arg('pace-ms') ?? 1500);
/** The first retry's wait; it doubles, to two minutes. Lowered only by tests. */
const RETRY_MS = Number(arg('retry-ms') ?? 15_000);
const ROOT = resolve(__dirname, '..');
const CACHE = resolve(arg('cache') ?? join(ROOT, '.fire-history'));
const OUT = resolve(arg('out') ?? join(ROOT, 'src/data/fire-baseline.json'));
const SOURCES = (arg('sources') ?? 'VIIRS_SNPP_SP,VIIRS_NOAA20_SP').split(',').map((s) => s.trim()) as FirmsArchiveSource[];

const say = (s: string) => process.stdout.write(`${s}\n`);
const safe = (s: string) => redactKey(s, KEY);

function fail(message: string): never {
  process.stderr.write(`\n${safe(message)}\n`);
  process.exit(1);
}

for (const s of SOURCES) {
  if (!(FIRMS_ARCHIVE_SOURCES as readonly string[]).includes(s)) {
    fail(`Unknown source ${s}. Use any of: ${FIRMS_ARCHIVE_SOURCES.join(', ')}`);
  }
}
if (!PLAN_ONLY && !KEY) {
  fail(
    'Set FIRMS_MAP_KEY first (free, from https://firms.modaps.eosdis.nasa.gov/api/map_key/):\n' +
      '  FIRMS_MAP_KEY=<your key> npm run fire-baseline\n' +
      'Or see what it would download without one:  npm run fire-baseline -- --plan',
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (d: Date) => d.toISOString().slice(0, 10);

// ------------------------------------------------------------- availability

/**
 * The archive's date range per source. The page does not document the CSV's
 * columns, so this reads any row that names the source and takes the earliest
 * and latest dates in it: robust to the columns, and wrong only if FIRMS put
 * an unrelated date on that row, which the plan printout would show.
 */
async function availability(): Promise<Map<string, { min: string; max: string }>> {
  const out = new Map<string, { min: string; max: string }>();
  if (PLAN_ONLY && !KEY) return out;
  const res = await fetch(`${BASE}/api/data_availability/csv/${encodeURIComponent(KEY)}/ALL`);
  const text = await res.text();
  if (!res.ok || /invalid/i.test(text.slice(0, 200))) {
    fail(`FIRMS refused the availability check (HTTP ${res.status}): ${text.slice(0, 200)}\nIs the map key right?`);
  }
  for (const line of text.split(/\r?\n/)) {
    const source = SOURCES.find((s) => line.includes(s));
    const dates = line.match(/\d{4}-\d{2}-\d{2}/g);
    if (source && dates) {
      const sorted = [...dates].sort();
      out.set(source, { min: sorted[0], max: sorted[sorted.length - 1] });
    }
  }
  return out;
}

/** The last whole year every source covers. */
function lastWholeYear(avail: Map<string, { min: string; max: string }>): number {
  const fallback = new Date().getUTCFullYear() - 1;
  const ends = SOURCES.map((s) => avail.get(s)?.max).filter((m): m is string => !!m);
  if (ends.length < SOURCES.length) return fallback;
  return Math.min(
    ...ends.map((m) => (m.slice(5) >= '12-31' ? Number(m.slice(0, 4)) : Number(m.slice(0, 4)) - 1)),
  );
}

// -------------------------------------------------------------------- plan

interface Chunk {
  source: FirmsArchiveSource;
  year: number;
  from: string;
  days: number;
  file: string;
}

function planChunks(years: number[]): Chunk[] {
  const chunks: Chunk[] = [];
  for (const source of SOURCES) {
    for (const year of years) {
      const end = Date.UTC(year, 11, 31);
      for (let t = Date.UTC(year, 0, 1); t <= end; t += 5 * 86_400_000) {
        const days = Math.min(5, Math.round((end - t) / 86_400_000) + 1);
        const from = iso(new Date(t));
        chunks.push({ source, year, from, days, file: join(CACHE, source, `${from}_${days}.csv`) });
      }
    }
  }
  return chunks;
}

// ---------------------------------------------------------------- download

class FatalFirms extends Error {}

/** One chunk, from the cache or from FIRMS. Returns the CSV text. */
async function fetchChunk(c: Chunk): Promise<string> {
  if (existsSync(c.file)) return readFileSync(c.file, 'utf8');

  const url = firmsAreaUrl(KEY, c.source, PLATEAU_BBOX, c.days, c.from, BASE);
  let lastError = '';
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const res = await fetch(url);
      const text = await res.text();
      const head = text.slice(0, 300);
      if (/invalid.*(map_?key|key)/i.test(head)) throw new FatalFirms(`FIRMS says the map key is invalid: ${head}`);
      if (res.status === 429 || /exceed|limit/i.test(head)) {
        say(`  FIRMS says the key is over its limit; waiting 10 minutes (attempt ${attempt} of 6)`);
        await sleep(10 * 60_000);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${head}`);
      // A header-only answer is a real "no fires"; an empty body is not an answer.
      if (text.trim() === '') throw new Error('empty response');
      parseFirmsCsv(text, c.source); // throws if it is not the CSV we expect
      mkdirSync(dirname(c.file), { recursive: true });
      writeFileSync(c.file, text);
      return text;
    } catch (e) {
      if (e instanceof FatalFirms) throw e;
      lastError = e instanceof Error ? e.message : String(e);
      const wait = Math.min(120_000, RETRY_MS * 2 ** (attempt - 1));
      say(`  ${c.source} ${c.from}: ${safe(lastError).slice(0, 160)}; retrying in ${wait / 1000} s`);
      await sleep(wait);
    }
  }
  throw new Error(lastError || 'gave up');
}

// ----------------------------------------------------------------- summary

function summary(b: FireBaseline, failed: number): string {
  const lines: string[] = [];
  const total = (m: Record<string, { D: number[][]; N: number[][] }>, dn: 'D' | 'N', y: number) =>
    Object.values(m).reduce((s, c) => s + c[dn].filter((e) => e[1] === y).reduce((t, e) => t + e[2], 0), 0);

  lines.push(`Rainbow fire baseline, built ${b.generated_at}`);
  lines.push(`Years ${b.years[0]}-${b.years[b.years.length - 1]} · sources ${b.method.sources.join(', ')}`);
  lines.push(`Unit: ${b.method.unit}.`);
  lines.push('');
  lines.push(
    `Detections read ${b.totals.detections} · low confidence left out ${b.totals.low_confidence} · ` +
      `outside Plateau ${b.totals.outside_plateau} · fire cell-days counted ${b.totals.cell_days}`,
  );
  lines.push('');
  lines.push('Per year (statewide fire cell-days):   day     night   sources with data');
  b.years.forEach((y, i) => {
    const d = total(b.lgas, 'D', i);
    const n = total(b.lgas, 'N', i);
    lines.push(`  ${y}                                 ${String(d).padStart(6)}  ${String(n).padStart(6)}   ${(b.coverage[y] ?? []).join(', ') || 'NONE'}`);
  });
  lines.push('  A year much lower than its neighbours with fewer sources is a coverage gap, not a quiet year.');
  lines.push('');

  lines.push('Per week of the year, statewide night cell-days summed over all years:');
  const weekly = Array.from({ length: 52 }, (_, w) =>
    Object.values(b.lgas).reduce((s, c) => s + weekHistory(c, 'N', w, b.years.length, 0).reduce((a, x) => a + x, 0), 0),
  );
  const peak = Math.max(1, ...weekly);
  weekly.forEach((n, w) => {
    const date = new Date(Date.UTC(2001, 0, 1 + w * 7)).toISOString().slice(5, 10);
    lines.push(`  wk ${String(w).padStart(2)} (${date}) ${String(n).padStart(6)} ${'#'.repeat(Math.round((n / peak) * 40))}`);
  });
  lines.push('');

  lines.push('LGAs by night cell-days, all years:');
  const byLga = Object.entries(b.lgas)
    .map(([k, c]) => [k, c.N.reduce((s, e) => s + e[2], 0), c.D.reduce((s, e) => s + e[2], 0)] as const)
    .sort((a, z) => z[1] - a[1]);
  for (const [k, n, d] of byLga) lines.push(`  ${k.padEnd(18)} night ${String(n).padStart(6)}   day ${String(d).padStart(6)}`);
  lines.push('');

  const wardsWithAny = Object.keys(b.wards).length;
  lines.push(`Wards with any fire in these years: ${wardsWithAny} of 207.`);
  if (failed > 0) lines.push(`INCOMPLETE: ${failed} request(s) failed. Run the command again.`);
  return lines.join('\n') + '\n';
}

// -------------------------------------------------------------------- main

async function main() {
  const avail = await availability();
  const to = Number(arg('to') ?? lastWholeYear(avail));
  const from = Number(arg('from') ?? to - 6);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from > to || from < 2012) {
    fail(`Bad years: ${from}-${to}. VIIRS starts in 2012.`);
  }
  const years = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const chunks = planChunks(years);
  const cached = chunks.filter((c) => existsSync(c.file)).length;
  const toFetch = chunks.length - cached;

  say(`Plateau box (W,S,E,N): ${PLATEAU_BBOX.join(', ')}`);
  for (const s of SOURCES) {
    const a = avail.get(s);
    say(`  ${s}: archive ${a ? `${a.min} to ${a.max}` : 'range unknown'}`);
  }
  say(`Years ${from}-${to}, ${SOURCES.length} source(s): ${chunks.length} requests, ${cached} already cached.`);
  say(`About ${Math.ceil((toFetch * (PACE_MS + 1500)) / 60_000)} minutes to download. Cache: ${CACHE}`);
  if (PLAN_ONLY) return;

  let done = 0;
  const failed: Chunk[] = [];
  const started = Date.now();
  for (const c of chunks) {
    const wasCached = existsSync(c.file);
    try {
      await fetchChunk(c);
    } catch (e) {
      if (e instanceof FatalFirms) fail(e.message);
      failed.push(c);
      say(`  GAVE UP on ${c.source} ${c.from} (+${c.days - 1} days): ${safe(String(e instanceof Error ? e.message : e)).slice(0, 160)}`);
    }
    done++;
    if (!wasCached) {
      if (done % 25 === 0) {
        const fetched = done - cached;
        const per = (Date.now() - started) / Math.max(1, fetched);
        say(`  ${done}/${chunks.length} · ${c.source} ${c.from} · about ${Math.ceil(((chunks.length - done) * per) / 60_000)} min left`);
      }
      await sleep(PACE_MS);
    }
  }

  if (failed.length > 0) {
    fail(
      `${failed.length} of ${chunks.length} requests still fail, so no baseline was written ` +
        '(a missing five days would read as five days without fires).\n' +
        'Run the same command again: everything that arrived is cached.',
    );
  }

  // Read the cache back, in plan order, and count.
  const coverage: Record<string, string[]> = {};
  function* detections(): Generator<BaselineDetection> {
    for (const c of chunks) {
      const { detections: rows } = parseFirmsCsv(readFileSync(c.file, 'utf8'), c.source);
      if (rows.length > 0) {
        const have = (coverage[c.year] ??= []);
        if (!have.includes(c.source)) have.push(c.source);
      }
      yield* rows;
    }
  }
  const baseline = buildBaseline({
    detections: detections(),
    years,
    sources: SOURCES,
    coverage,
    place: placeInPlateau,
    generatedAt: new Date().toISOString(),
  });

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(baseline)}\n`);
  const report = summary(baseline, 0);
  const reportFile = OUT.replace(/\.json$/, '.summary.txt');
  writeFileSync(reportFile, report);
  say('');
  say(report);
  say(`Wrote ${OUT}`);
  say(`Wrote ${reportFile}`);
  say('Send both files back (or commit them); the cache folder is not needed any more.');
}

// Never let a stack trace print the key.
main().catch((e) => fail(e instanceof Error ? `${e.message}` : String(e)));
