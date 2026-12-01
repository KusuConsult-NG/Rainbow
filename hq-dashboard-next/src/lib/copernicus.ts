/**
 * The Copernicus Data Space Ecosystem (CDSE) Sentinel Hub APIs, as the
 * burn-scar evidence uses them: a token, a catalogue search, and images.
 *
 * Free with a Copernicus account. Credentials are an OAuth client made in the
 * CDSE dashboard (User Settings → OAuth clients), set on the console as
 * CDSE_CLIENT_ID and CDSE_CLIENT_SECRET. The free tier is 10,000 processing
 * units and 10,000 requests a month; one piece of evidence is a catalogue
 * search and four small images (a 3 km square), far inside that.
 *
 * Endpoints, checked against the live service on 2026-11-30 (each answers
 * 401 without a token, where an unknown path answers 503):
 *   token     identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token
 *   catalogue sh.dataspace.copernicus.eu/api/v1/catalog/1.0.0/search   (collection "sentinel-2-l2a")
 *   images    sh.dataspace.copernicus.eu/api/v1/process
 *
 * Server only: the secret must never reach a browser. Errors are returned
 * with the secret removed.
 */

import type { Bbox, Scene } from './burn-scar';

export const CDSE_TOKEN_URL =
  'https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token';
export const CDSE_CATALOG_URL = 'https://sh.dataspace.copernicus.eu/api/v1/catalog/1.0.0/search';
export const CDSE_PROCESS_URL = 'https://sh.dataspace.copernicus.eu/api/v1/process';
export const S2_L2A = 'sentinel-2-l2a';
/** The Copernicus DEM, 30 m (GLO-30), served through the same Process API. */
export const DEM = 'dem';
export const DEM_INSTANCE = 'COPERNICUS_30';

const TIMEOUT_MS = 60_000;
const CRS84 = 'http://www.opengis.net/def/crs/OGC/1.3/CRS84';

export interface CdseCredentials {
  clientId: string;
  clientSecret: string;
}

/** One input image to a process request: a scene's time range, named for an evalscript's `datasource`. */
export interface ProcessInput {
  id?: string;
  from: string;
  to: string;
}

export interface CdseClient {
  searchScenes(bbox: Bbox, from: string, to: string): Promise<Scene[]>;
  image(bbox: Bbox, size: number, inputs: ProcessInput[], evalscript: string): Promise<Uint8Array>;
  /** The Copernicus DEM over a box, drawn by `evalscript` (the 3D incident view). */
  terrain(bbox: Bbox, size: number, evalscript: string): Promise<Uint8Array>;
}

let cached: { token: string; until: number; clientId: string } | null = null;

async function token(creds: CdseCredentials, now = Date.now()): Promise<string> {
  if (cached && cached.clientId === creds.clientId && cached.until > now) return cached.token;
  const res = await fetch(CDSE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: 'no-store',
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
  if (!res.ok || !body.access_token) {
    throw new Error(`Copernicus refused the credentials (HTTP ${res.status}); check CDSE_CLIENT_ID and CDSE_CLIENT_SECRET`);
  }
  // Renew a minute early; 5 minutes if the lifetime is not given.
  const life = (body.expires_in ?? 300) * 1000;
  cached = { token: body.access_token, until: now + life - 60_000, clientId: creds.clientId };
  return body.access_token;
}

/** For tests: forget the cached token. */
export function forgetCdseToken(): void {
  cached = null;
}

async function failure(res: Response, what: string): Promise<Error> {
  const text = await res.text().catch(() => '');
  return new Error(`${what} failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
}

export function cdseClient(creds: CdseCredentials): CdseClient {
  const redact = (e: unknown) => {
    const m = e instanceof Error ? e.message : String(e);
    return new Error(creds.clientSecret ? m.split(creds.clientSecret).join('[CDSE_SECRET]') : m);
  };

  async function process(bbox: Bbox, size: number, data: unknown[], evalscript: string, what: string): Promise<Uint8Array> {
    try {
      const t = await token(creds);
      const res = await fetch(CDSE_PROCESS_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json', accept: 'image/png' },
        body: JSON.stringify({
          input: { bounds: { bbox, properties: { crs: CRS84 } }, data },
          output: {
            width: size,
            height: size,
            responses: [{ identifier: 'default', format: { type: 'image/png' } }],
          },
          evalscript,
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: 'no-store',
      });
      if (!res.ok) throw await failure(res, what);
      if (!(res.headers.get('content-type') ?? '').includes('image/png')) {
        throw new Error(`Copernicus answered ${res.headers.get('content-type') || 'no type'}, not an image`);
      }
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      throw redact(e);
    }
  }

  return {
    async searchScenes(bbox, from, to) {
      try {
        const t = await token(creds);
        const scenes: Scene[] = [];
        let next: unknown;
        // A few pages at most: a 3 km square over 60 days is a few dozen scenes.
        for (let page = 0; page < 5; page += 1) {
          const res = await fetch(CDSE_CATALOG_URL, {
            method: 'POST',
            headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
            body: JSON.stringify({
              bbox,
              datetime: `${from}/${to}`,
              collections: [S2_L2A],
              limit: 100,
              ...(next !== undefined ? { next } : {}),
            }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
            cache: 'no-store',
          });
          if (!res.ok) throw await failure(res, 'Copernicus catalogue search');
          const body = (await res.json()) as {
            features?: { id: string; properties?: { datetime?: string; 'eo:cloud_cover'?: number } }[];
            context?: { next?: unknown };
          };
          for (const f of body.features ?? []) {
            const datetime = f.properties?.datetime;
            const cloud = f.properties?.['eo:cloud_cover'];
            if (datetime && typeof cloud === 'number') scenes.push({ id: f.id, datetime, cloud });
          }
          next = body.context?.next;
          if (next === undefined || next === null) break;
        }
        return scenes;
      } catch (e) {
        throw redact(e);
      }
    },

    async image(bbox, size, inputs, evalscript) {
      return process(
        bbox,
        size,
        inputs.map((i) => ({
          ...(i.id ? { id: i.id } : {}),
          type: S2_L2A,
          dataFilter: { timeRange: { from: i.from, to: i.to }, mosaickingOrder: 'leastCC' },
        })),
        evalscript,
        'Copernicus image request',
      );
    },

    async terrain(bbox, size, evalscript) {
      return process(
        bbox,
        size,
        [{ type: DEM, dataFilter: { demInstance: DEM_INSTANCE }, processing: { upsampling: 'BILINEAR', downsampling: 'BILINEAR' } }],
        evalscript,
        'Copernicus terrain request',
      );
    },
  };
}
