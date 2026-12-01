// Place names for Ask the map. What must hold: a commander's spelling finds
// the stored name; a ward is found by either numeral form; an LGA beats a
// ward of the same name; an unknown place is never silently swapped for
// another (only offered as a suggestion).
import { describe, expect, it } from 'vitest';

import { allLgas, lookupPlace, wardsOf } from './ask-map-places';

describe('lookupPlace', () => {
  it('finds an LGA however it is written', () => {
    for (const name of ['Riyom', 'riyom', ' RIYOM ', 'Riyom LGA', 'riyom local government']) {
      expect(lookupPlace(name).matches[0]).toEqual({ lga: 'RIYOM', ward: null });
    }
  });

  it('finds a ward by Roman or Arabic numeral, in the spelling the app stores', () => {
    for (const name of ['Gindiri 2', 'gindiri II', 'GINDIRI  II', 'Gindiri 11']) {
      expect(lookupPlace(name).matches).toEqual([{ lga: 'MANGU', ward: 'GINDIRI  II' }]);
    }
  });

  it('lists the LGA before a ward of the same name', () => {
    const m = lookupPlace('Bokkos').matches;
    expect(m[0]).toEqual({ lga: 'BOKKOS', ward: null });
    expect(m).toContainEqual({ lga: 'BOKKOS', ward: 'BOKKOS' });
  });

  it('within an LGA, only that LGA\'s wards', () => {
    expect(lookupPlace('Bokkos', 'Bokkos').matches).toEqual([{ lga: 'BOKKOS', ward: 'BOKKOS' }]);
    expect(lookupPlace('Gindiri 2', 'Riyom').matches).toEqual([]);
  });

  it('never matches a place it does not know; near names are only suggestions', () => {
    const lagos = lookupPlace('Lagos');
    expect(lagos.matches).toEqual([]);
    expect(lagos.suggestions).toEqual([]);
    const partial = lookupPlace('Gindiri');
    expect(partial.matches).toEqual([]);
    expect(partial.suggestions.map((s) => s.ward)).toEqual(expect.arrayContaining(['GINDIRI  I', 'GINDIRI  II']));
  });

  it('knows all seventeen LGAs and their wards', () => {
    expect(allLgas()).toHaveLength(17);
    expect(wardsOf('mangu')).toContain('GINDIRI  II');
    expect(wardsOf('Nowhere')).toEqual([]);
  });
});
