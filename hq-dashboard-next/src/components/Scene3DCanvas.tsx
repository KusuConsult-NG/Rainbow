'use client';
import { useEffect, useMemo, useState } from 'react';
import DeckGL from '@deck.gl/react';
import { MapView, type MapViewState } from '@deck.gl/core';
import { PathLayer, ScatterplotLayer, SolidPolygonLayer } from '@deck.gl/layers';
import { SimpleMeshLayer } from '@deck.gl/mesh-layers';

import { densify, terrainMesh, type ReplayEvent, type SceneBody, type TerrainGrid } from '@/lib/scene-mesh';

/**
 * The 3D drawing itself (deck.gl, WebGL). Loaded only when an HQ officer
 * opens the 3D view (Incident3D.tsx), so the console's first load does not
 * carry it.
 *
 * Ground: the terrain mesh with the Sentinel-2 image on it. On top, at the
 * ground's height: OpenStreetMap roads and buildings, then Rainbow's own
 * data up to the replay time: reports (red), the reporting handset's route
 * (cyan), fires seen from space (orange).
 */

const FLAT: TerrainGrid = { width: 2, height: 2, metres: [0, 0, 0, 0] };

const ROAD_WIDTH: Record<string, number> = { motorway: 14, trunk: 12, primary: 10, secondary: 8, tertiary: 6 };

export interface Scene3DCanvasProps {
  scene: SceneBody;
  shown: ReplayEvent[];
  exaggeration: number;
}

export default function Scene3DCanvas({ scene, shown, exaggeration }: Scene3DCanvasProps) {
  const [texture, setTexture] = useState<HTMLImageElement | null>(null);

  // The ground image arrives as a data URL; decoding it to an <img> keeps the
  // texture inside img-src (data:) rather than a fetch.
  useEffect(() => {
    let alive = true;
    if (!scene.image) return;
    const img = new Image();
    img.onload = () => {
      if (alive) setTexture(img);
    };
    img.src = scene.image.dataUrl;
    return () => {
      alive = false;
    };
  }, [scene.image]);

  const mesh = useMemo(() => terrainMesh(scene.terrain ?? FLAT, scene.bbox, scene.terrain ? exaggeration : 1), [scene.terrain, scene.bbox, exaggeration]);

  const initialViewState: MapViewState = useMemo(
    () => ({ longitude: mesh.anchor[0], latitude: mesh.anchor[1], zoom: 13.3, pitch: 55, bearing: 0, maxPitch: 80 }),
    [mesh],
  );

  const lift = (lng: number, lat: number, up: number): [number, number, number] => [lng, lat, mesh.heightAt(lng, lat) + up];

  const reports = shown.filter((e) => e.kind === 'REPORT' && e.lng !== undefined);
  const fires = shown.filter((e) => e.kind === 'FIRE');
  const route = densify(shown.filter((e) => e.kind === 'ROUTE').map((e) => [e.lng!, e.lat!] as [number, number])).map(([lng, lat]) => lift(lng, lat, 6));
  const roads = useMemo(() => (scene.osm?.roads ?? []).map((r) => ({ kind: r.kind, path: densify(r.path) })), [scene.osm]);

  const layers = [
    new SimpleMeshLayer({
      id: 'ground',
      data: [{ position: [mesh.anchor[0], mesh.anchor[1], 0] }],
      mesh: { attributes: mesh.attributes, indices: mesh.indices },
      texture: texture ?? undefined,
      getPosition: (d: { position: [number, number, number] }) => d.position,
      getColor: [120, 128, 120],
      material: { ambient: 0.55, diffuse: 0.6, shininess: 8, specularColor: [30, 30, 30] },
    }),
    new SolidPolygonLayer({
      id: 'buildings',
      data: scene.osm?.buildings ?? [],
      extruded: true,
      getPolygon: (b: { ring: [number, number][] }) => {
        const z = mesh.heightAt(b.ring[0][0], b.ring[0][1]);
        return b.ring.map(([lng, lat]) => [lng, lat, z] as [number, number, number]);
      },
      getElevation: 4 * exaggeration,
      getFillColor: [222, 214, 196, 230],
    }),
    new PathLayer({
      id: 'roads',
      data: roads,
      getPath: (r: { path: [number, number][] }) => r.path.map(([lng, lat]) => lift(lng, lat, 2)),
      getWidth: (r: { kind: string }) => ROAD_WIDTH[r.kind] ?? 4,
      widthUnits: 'meters',
      widthMinPixels: 1,
      getColor: [250, 245, 230, 210],
    }),
    new PathLayer({
      id: 'route',
      data: route.length > 1 ? [{ path: route }] : [],
      getPath: (d: { path: [number, number, number][] }) => d.path,
      getWidth: 8,
      widthUnits: 'meters',
      widthMinPixels: 3,
      getColor: [0, 200, 230, 255],
    }),
    new ScatterplotLayer({
      id: 'fires',
      data: fires,
      getPosition: (e: ReplayEvent) => lift(e.lng!, e.lat!, 8),
      getRadius: 60,
      radiusMinPixels: 5,
      getFillColor: [255, 140, 0, 220],
      stroked: true,
      getLineColor: [80, 30, 0, 255],
      lineWidthMinPixels: 1,
    }),
    new ScatterplotLayer({
      id: 'reports',
      data: reports,
      getPosition: (e: ReplayEvent) => lift(e.lng!, e.lat!, 10),
      getRadius: 30,
      radiusMinPixels: 6,
      getFillColor: [230, 30, 45, 255],
      stroked: true,
      getLineColor: [255, 255, 255, 255],
      lineWidthMinPixels: 2,
    }),
  ];

  return (
    <DeckGL
      views={new MapView({ repeat: false })}
      initialViewState={initialViewState}
      controller={{ dragRotate: true, touchRotate: true }}
      layers={layers}
      style={{ position: 'absolute', inset: '0' }}
    />
  );
}
