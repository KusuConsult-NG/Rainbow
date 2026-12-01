/**
 * Plateau place names for "Ask the map": the LGA or ward a question names, in
 * the spelling the database stores.
 *
 * A commander types "Riyom", "riyom lga", "Gindiri 2" or "Mangu II". The
 * incidents carry whatever the app wrote (`alerts.geo_lga`, `geo_ward`), and
 * the app writes the names in assets/geo/plateau_wards.json, the same file
 * ward_centroids.ts is generated from. So that list is the gazetteer: a name
 * is matched against it by geo_key (case, spacing and Roman/Arabic numerals
 * ignored), and a name it does not hold is reported as unknown, never guessed.
 */

import { geoKey } from './geo-key';
import { wardCentroids } from './ward_centroids';

export interface PlaceMatch {
  lga: string;
  /** Null when the name matched a whole LGA. */
  ward: string | null;
}

export interface PlaceLookup {
  /** Exact matches (by geo_key). Several when a ward name exists in more than one LGA. */
  matches: PlaceMatch[];
  /** Near names to offer when nothing matched exactly. */
  suggestions: PlaceMatch[];
}

const LGAS: string[] = [...new Set(wardCentroids.map((w) => w.lga))].sort();

/** "riyom lga", "Riyom L.G.A." and "Riyom local government" all mean Riyom. */
function cleaned(name: string): string {
  return geoKey(
    name
      .replace(/\b(l\.?\s?g\.?\s?a\.?|local government( area)?)$/i, '')
      .replace(/\bward$/i, '')
      .trim(),
  );
}

/** Arabic numerals as the app writes them (Roman), for one more comparison. */
function romanised(key: string): string {
  return key.replace(/\s111$/, ' III').replace(/\s11$/, ' II').replace(/\s1$/, ' I').replace(/\s3$/, ' III').replace(/\s2$/, ' II');
}

/** Every LGA in the gazetteer. */
export function allLgas(): string[] {
  return LGAS;
}

/** The wards of one LGA, as stored. Empty for an unknown LGA. */
export function wardsOf(lga: string): string[] {
  const k = geoKey(lga);
  return wardCentroids.filter((w) => geoKey(w.lga) === k).map((w) => w.ward);
}

/**
 * The place a name means. Within an LGA when `inLga` is given. A name that is
 * both an LGA and a ward (Mangu, Bokkos) returns the LGA first.
 */
export function lookupPlace(name: string, inLga?: string | null): PlaceLookup {
  const key = cleaned(name);
  if (!key) return { matches: [], suggestions: [] };
  const keys = new Set([key, geoKey(romanised(key))]);
  const lgaKey = inLga ? cleaned(inLga) : null;

  const matches: PlaceMatch[] = [];
  if (!lgaKey) {
    for (const lga of LGAS) if (keys.has(geoKey(lga))) matches.push({ lga, ward: null });
  }
  for (const w of wardCentroids) {
    if (lgaKey && geoKey(w.lga) !== lgaKey) continue;
    if (keys.has(geoKey(w.ward))) matches.push({ lga: w.lga, ward: w.ward });
  }
  if (matches.length > 0) return { matches, suggestions: [] };

  // Nothing exact: names that contain it, or that it contains, as suggestions.
  const suggestions: PlaceMatch[] = [];
  const near = (candidate: string) => {
    const c = geoKey(candidate);
    return key.length >= 3 && (c.includes(key) || (c.length >= 4 && key.includes(c)));
  };
  if (!lgaKey) for (const lga of LGAS) if (near(lga)) suggestions.push({ lga, ward: null });
  for (const w of wardCentroids) {
    if (lgaKey && geoKey(w.lga) !== lgaKey) continue;
    if (near(w.ward)) suggestions.push({ lga: w.lga, ward: w.ward });
  }
  return { matches: [], suggestions: suggestions.slice(0, 10) };
}
