# The 3D incident view

HQ can open any incident that has a GPS position in 3D. This is intelligence
layer phase 3, the plan's seventh component.

Open an incident on the board and press **3D VIEW** in the panel. The view
shows a 6 km square around the incident:

| Layer | Source | How old |
|---|---|---|
| Terrain | Copernicus DEM GLO-30, 30 m | Static |
| Ground image | Sentinel-2: the newest pass with 20% cloud or less in the last 120 days, else the least cloudy | **Days or weeks.** The capture date and age are printed in yellow, with "NOT live" |
| Roads and buildings | OpenStreetMap, through the Overpass API, where volunteers have mapped them | As mapped; "© OpenStreetMap contributors" |
| Reports | The incident's reports (red), from the board | Live |
| Reporting handset's route | `incident_tracks` (cyan), from the board | Live |
| Fires from space | NASA FIRMS detections in the square, from 12 hours before the incident to 72 hours after (orange) | About 3 hours behind the satellite |
| Log | Dispatches, escalations and the resolution, where each has a time of its own | Live |

**The time slider** replays the incident in order. It runs from the first event
to the last, or to now while the incident is open. **Play** steps through it,
and the panel on the right lists the latest events up to the slider's time.
**Relief ×** exaggerates the hills (1, 1.5, 2 or 3). Reports, the route and
fires stay on the ground at any setting.

## What it does not show

- **Unit movements.** The database keeps only each unit's current position
  (`telemetry`), not a history, so there is no trail to replay. The view says
  so. Keeping one per incident would mean the units' app writes to
  `incident_tracks` while dispatched, as the reporter's handset does. That is a
  separate decision, about keeping officers' positions.
- **Anything live from the sky.** No drone or camera is connected yet. When one
  is, it becomes one more layer.
- **Ward risk changes over time.** The ward grid has no history to replay yet.

## Where it comes from

- `/api/intel/scene` (HQ only) builds the ground: terrain, image and map. The
  code is `lib/scene-3d.ts`.
  - A complete ground is kept for a day in the private `intel-evidence` bucket,
    at `scene/<incident id>.json`.
  - A ground with a part missing is not kept, so the next opening tries again.
  - Fires are read fresh every time.
- `components/Incident3D.tsx` is the panel and the replay.
- `components/Scene3DCanvas.tsx` draws it with deck.gl (MIT licence, pinned to
  9.3.12). It loads only when the view opens, so the console's first load does
  not carry it.
- `lib/scene-mesh.ts` holds the arithmetic (terrain mesh, heights, replay
  order), tested without a browser.

**Nothing about the incident's people leaves Plateau Eye for this.** Copernicus
and OpenStreetMap are sent only the square's corners.

## Setting it up

- **Terrain and ground image:** these need the Copernicus account that the burn
  evidence already uses (`CDSE_CLIENT_ID`, `CDSE_CLIENT_SECRET`;
  `docs/RAILWAY.md`). One opening costs a catalogue search, one terrain request
  and one image request, then nothing for a day. Without the account, the view
  still opens, drawn flat with roads, buildings and the replay, and says why.
- **OpenStreetMap:** this needs no key. The console server must be able to
  reach `overpass-api.de`. If it cannot, the view says roads and buildings could
  not be fetched.
- **Migration:** none. The view uses the `intel-evidence` bucket from
  migration 49.

## Not yet checked against the live services

The terrain request uses the Copernicus Process API's `dem` collection
(`demInstance: COPERNICUS_30`). The request shape follows the API's
documentation, and the tests exercise it with a stand-in service. Check it once
against the real account after deploying: open an incident in 3D and confirm
that the terrain is not flat and that no "Terrain could not be fetched" note
appears.
