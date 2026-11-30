# Building the fire baseline (run once)

Phase 2B needs to know what normal looks like before it can call a fire
unusual. In the dry season most of Plateau burns every year: farms, bush and
grazing land. A fire is only worth an advisory when it is somewhere, and at a
time, that fires don't usually happen. The baseline holds that history: fires
per ward, per week of the year, by day and by night, over the last seven
years of NASA's satellite archive.

It is built once, on your own computer, with your FIRMS map key. The key never
leaves your machine, and nothing about the key is written to the output.

## 1. Get a map key (free, two minutes)

Go to <https://firms.modaps.eosdis.nasa.gov/api/map_key/>, enter an email
address, and copy the 32-character key from the email. It is the same key the
console uses as `FIRMS_MAP_KEY`.

## 2. Run it

You need Node.js 20 or newer, and a checkout of this repository.

```bash
cd hq-dashboard-next
npm ci
```

Check what it will download (no key needed):

```bash
npm run fire-baseline -- --plan
```

Then run it:

```bash
FIRMS_MAP_KEY=paste-your-key-here npm run fire-baseline
```

On Windows PowerShell, run these two commands instead:

```powershell
$env:FIRMS_MAP_KEY="paste-your-key-here"
npm run fire-baseline
```

**What to expect:**
- **Requests:** about 1,030. That covers 7 years, 2 satellites (S-NPP and NOAA-20), and 5 days per request.
- **Time:** under an hour. It pauses between requests so the key stays well under its limit of 5000 transactions per 10 minutes. It prints progress every 25 requests.
- **Stopping and resuming:** you can stop it whenever you like (Ctrl-C, closing the laptop, losing the network). Run the same command again and it carries on: every answer is saved in `hq-dashboard-next/.fire-history/` as it arrives.
- **Incomplete runs:** if any request still fails after six tries, it writes nothing and tells you to run it again. A missing five days would look like five days without fires, which is the one thing a baseline must not believe.
- **Invalid key:** it stops at once and says so.

## 3. Send back the two files

When it finishes it writes these two files, and prints the report:

| File | What it is |
|---|---|
| `hq-dashboard-next/src/data/fire-baseline.json` | The counts (a few hundred KB at most) |
| `hq-dashboard-next/src/data/fire-baseline.summary.txt` | A plain report: totals per year, the fire season week by week, and every LGA |

Commit both, or send them back in the conversation. Before you do, read the summary. It has a "sources with data" column. A year that is much lower than the years either side of it, with fewer sources listed, is a gap in the archive, not a quiet year. Say so if you see one.

The `.fire-history/` folder can be deleted afterwards. Git already ignores it.

## Options

| Option | Default | |
|---|---|---|
| `--from 2019 --to 2025` | the last 7 whole years the archive covers | The years. Whole years only. |
| `--sources VIIRS_SNPP_SP,VIIRS_NOAA20_SP` | both | The satellites to read. NOAA-20 has only flown since 2018, so earlier years have S-NPP alone. |
| `--pace-ms 1500` | 1500 | The pause between requests. |
| `--plan` | | Show what it would download, without a key. |

## What is counted

The unit is the **fire cell-day**: one grid cell of about 440 m that had at least one nominal- or high-confidence detection on one day, counted separately by day and by night.
- **Why not raw detections:** one large fire covers many pixels, and two satellites see the same fire twice. Counting cell-days stops either from inflating the history.
- **Low-confidence detections are left out.** The corroboration rule leaves them out too, so the history and the live feed are counted the same way.
- **Placement:** each cell-day is placed in an LGA by the boundary polygons, then in the nearest ward of that LGA. That is the same rule used for incidents (`lib/fire-place.ts`).

`lib/fire-baseline.ts` is the code, and its tests pin these rules.

## What it switches on

Once `fire-baseline.json` is committed and deployed, the fire fetch every 30 minutes starts raising **night-fire advisories** to HQ (`lib/fire-advisory.ts`; the console's Fire Advisories tab). A ward's night fires are compared with its own night fires in the same weeks of each baseline year:
- **No night fires here before:** the ward had night fires in those weeks in at most 1 of the years. Any night fire there now raises an advisory.
- **Far above its busiest year:** at least 3 fire cells in one night, and at least 3 times the busiest year's average night for those weeks.

Day fires never raise one. HQ acknowledges or dismisses each advisory, with a note. Until the file is deployed, the tab says the check is not running, and nothing is raised.
