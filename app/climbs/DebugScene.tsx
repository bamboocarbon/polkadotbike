'use client';

/**
 * SCRATCH debug scene for Phase 3 geometry verification — not part of the
 * shipped site. Delete once the ribbon shape is confirmed clean, or once
 * the real ClimbMorph3D component (Phase 5) supersedes it.
 *
 * Parameterized by `slug` (2026-08-13) so additional climbs can be pointed
 * at without code changes, once their GPX/roadbook-anchors/basemap/terrain
 * pipeline has been run — see project_cyclegear_climb_3d.md memory. Route
 * data is fetched at runtime from public/climbs/routes/{slug}.json (a
 * public/ copy build-climb-routes.ts now writes alongside its data/ output)
 * rather than a static import, since a static import can't be keyed by a
 * value only known at request time.
 */
import { Canvas, useThree, useFrame } from '@react-three/fiber';
import { OrbitControls, Line, Text, Billboard } from '@react-three/drei';
import { useMemo, useRef, useEffect, useState, forwardRef, useImperativeHandle } from 'react';
import * as THREE from 'three';
import { buildMorphGeometry, buildRibbonColors, smoothGradients, computeExaggeration, type RoutePoint } from '@/lib/climbs/morphGeometry';
import { colourForGradient } from '@/lib/climbs/gradientColour';
import { GPX_PARTIAL_CLIMB_SLUGS, GPX_PARTIAL_CLIMB_CAVEAT, GPX_UNAVAILABLE_CLIMB_SLUGS, GPX_2026_GRAND_TOUR_SLUGS, GPX_2027_GRAND_TOUR_SLUGS } from '@/lib/climbGpxCaveats';
import { CLIMB_STRAVA_SEGMENTS } from '@/lib/climbStravaSegments';
import { trackGpxDownload } from '@/lib/trackGpxDownload';

// Basemap imagery + terrain data (webp/json/terrain.json per climb) live in
// Cloudflare R2, not in public/ — they were duplicating ~90MB+ into every
// single Vercel deployment (Deployment Storage cap), see project_cyclegear
// memory 2026-09-06. Uploaded once via `wrangler r2 object put`, served from
// assets.polkadotbike.com (custom domain on the polkadotbike-assets bucket).
const BASEMAP_BASE_URL = 'https://assets.polkadotbike.com/basemaps';

// Gradient-coloured ahead-line + white terrain-following marker on every
// view, replacing the old flat yellow/red split — trialled on col-de-sarenne
// only (2026-08-26), rolled out to every climb (2026-08-27) once confirmed.

// The shared green/yellow/red bands (gradientColour.ts) are tuned for the
// Wedge/Route-flat ribbon and used site-wide — deliberately NOT edited here,
// so this stays scoped to the experiment. Robin: the same colours read as
// "glary" as a thin line over the terrain's own bright basemap (different
// context from the wide, unlit ribbon mesh they were tuned for). Desaturate
// toward grey and darken slightly, same hue, softer punch — tune
// MUTE_DESATURATE/MUTE_DARKEN further if still too strong.
const MUTE_DESATURATE = 0.15; // 0 = original colour, 1 = flat grey — was 0.35, eased off (Robin: "too much")
const MUTE_DARKEN = 0.92; // overall brightness multiplier after desaturating — was 0.82
function mutedGradientColour(pct: number): THREE.Color {
  const c = colourForGradient(pct);
  const grey = (c.r + c.g + c.b) / 3;
  return new THREE.Color(
    (c.r + (grey - c.r) * MUTE_DESATURATE) * MUTE_DARKEN,
    (c.g + (grey - c.g) * MUTE_DESATURATE) * MUTE_DARKEN,
    (c.b + (grey - c.b) * MUTE_DESATURATE) * MUTE_DARKEN
  );
}

// Same knock-back as mutedGradientColour, applied to the white marker
// (Robin: "knock back the white marker the same amount as the red, green,
// yellow") — desaturating white toward its own grey is a no-op (white IS
// already r=g=b), so only MUTE_DARKEN actually does anything here, same
// factor as the gradient colours.
const MUTED_WHITE = new THREE.Color(MUTE_DARKEN, MUTE_DARKEN, MUTE_DARKEN);

export type SceneState = 'A' | 'B' | 'C';
export type MapStyle = 'flat' | 'terrain';

interface RouteData {
  route: RoutePoint[];
  lengthM: number;
  totalAscentM: number;
  exaggeration: number;
  footprintScale: number;
}

// Per-climb landmark labels (name + distance-along-route) — found by
// matching the map's own place-name marker to where the route's elevation
// curve crosses that point's known altitude (e.g. Velefique's 925m). Add an
// entry here as each new climb gets this same research done; climbs
// without one still get the start/summit km markers, just no town names.
const LANDMARKS: Record<string, { distanceM: number; label: string }[]> = {
  'alto-de-velefique': [
    { distanceM: 0, label: 'Tabernas' },
    { distanceM: 16460, label: 'Velefique' },
  ],
  'alto-de-aitana': [
    { distanceM: 12073, label: 'Port de Tudons' }, // from the GPX's own embedded waypoint, 7m off the route
  ],
  // From the GPX's own embedded waypoints (all 1-28m off the route, same
  // validate-before-trusting check as Aitana's) — Copper Basin and
  // Wildhorse each appear twice because this loop genuinely passes near
  // both locations twice, not a data duplication.
  'rpi-fully-loaded': [
    { distanceM: 18990, label: 'Trail Creek' },
    { distanceM: 74937, label: 'Burma Road' },
    { distanceM: 98193, label: 'Copper Basin' },
    { distanceM: 98223, label: 'Big Lost' },
    { distanceM: 127759, label: 'Copper Basin' },
    { distanceM: 145309, label: 'Wildhorse' },
    { distanceM: 150824, label: 'Wildhorse' },
    { distanceM: 155024, label: 'El Diablito' },
  ],
  // Same real aid-station/place waypoints as rpi-fully-loaded (identical
  // lat/lon in this course's own GPX — confirmed, not assumed), matched
  // against this shorter course's own route (6-29m gaps).
  'rpi-baked-potato': [
    { distanceM: 18980, label: 'Trail Creek' },
    { distanceM: 74934, label: 'Burma Road' },
    { distanceM: 98185, label: 'Copper Basin' },
    { distanceM: 98215, label: 'Big Lost' },
    { distanceM: 104589, label: 'Copper Basin' },
    { distanceM: 122102, label: 'Wildhorse' },
    { distanceM: 127615, label: 'Wildhorse' },
    { distanceM: 131815, label: 'El Diablito' },
  ],
  'rpi-french-fry': [
    { distanceM: 31127, label: 'El Diablito' },
    { distanceM: 38807, label: 'Wildhorse' },
    { distanceM: 57102, label: 'Wildhorse' },
    { distanceM: 73449, label: 'Trail Creek' },
  ],
  'rpi-dollarhide': [
    { distanceM: 18196, label: "Frenchman's Hot Spring" },
  ],
  // Read directly off cheqmtb.com's own 2026 course map (mile markers
  // printed next to each named feature), not GPS-matched against the GPX —
  // its <wpt> track has no embedded waypoints (unlike Aitana/RPI above) to
  // validate against. Both courses share the same northern loop out of
  // Hayward; where the map prints two mile numbers at one physical point
  // (e.g. "High Point 4.1 / 30.2") the small one (0-15.7 range) is Short &
  // Fat's own pass and the large one (16-41.7) is Chequamegon 40's — S&F's
  // total is 15.7mi, Cheq 40's is 41.7mi, matching each course's real
  // length closely enough (25.3km/67.0km) to trust the pairing. Cheq 40 Pro
  // isn't marked separately on the map at all (it's ~4.2km/2.6mi shorter
  // than the standard 40) and no exact diff is known, so it gets no entries
  // here rather than a guessed scaling.
  'cheq-40': [
    { distanceM: 4023, label: 'Rollout' },
    { distanceM: 7725, label: 'Fish Hatchery' },
    { distanceM: 13358, label: 'Mosquito Brook Road' },
    { distanceM: 16415, label: 'Phipps Fire Lane' },
    { distanceM: 19634, label: 'Gravel Pit Feed Station' },
    { distanceM: 29612, label: 'Highway OO' },
    { distanceM: 32026, label: 'Janet Rd' },
    { distanceM: 36854, label: "Martel's Pothole" },
    { distanceM: 38141, label: 'Telemark Road' },
    { distanceM: 40073, label: 'Firetower Hill Climb' },
    { distanceM: 41682, label: 'Seven Sisters' },
    { distanceM: 43130, label: 'Firetower Descent' },
    { distanceM: 48602, label: 'High Point' },
    { distanceM: 49246, label: 'Camp 38 ATV Trail' },
    { distanceM: 51177, label: 'Telemark Road' },
    { distanceM: 54074, label: 'TT Trailhead' },
  ],
  'cheq-short-fat': [
    { distanceM: 6598, label: 'High Point' },
    { distanceM: 7242, label: 'Camp 38 ATV Trail' },
    { distanceM: 9173, label: 'Telemark Road' },
    { distanceM: 10783, label: 'Feed Station' },
    { distanceM: 12070, label: 'TT Trailhead' },
    { distanceM: 14645, label: 'North End Trailhead' },
    // Not printed with its own mile number on the map — estimated as the
    // midpoint of the two North End Trailhead passes either side of it
    // (9.1mi / 13.0mi), since Big Bertha sits within that sub-loop.
    { distanceM: 17783, label: 'Big Bertha' },
    { distanceM: 20921, label: 'North End Trailhead' },
  ],
};

// Wider horizontal "footprint" than the raw GPX-projected x/z — validated
// on the two Stage 3 climbs (col-de-mont-louis, font-romeu) before rolling
// out here to every climb. Stretches x/z only, applied once here at the
// source so every consumer (ribbon geometry, terrain mesh/skirt, camera,
// markers) inherits the same wider layout automatically without needing its
// own scaling logic. Elevation (both the route's own exaggeration and the
// terrain heightmap) is untouched — this is the horizontal counterpart to
// computeExaggeration's vertical-only scale, not a general zoom.
// Default for the Grand Tour climbs (2 — unchanged, still what every one of
// them renders with). A per-instance override is threaded through via
// DebugScene's own `footprintScale` prop (see RouteData.footprintScale)
// rather than changed here, so this stays untouched for the 60 already-
// tuned/live climb pages — added 2026-08-30 for Rebecca's Private Idaho's
// much longer, shallower-gradient routes, where computeExaggeration's
// vertical scale hits its own ceiling clamp (15x, vs ~3x for a typical
// mountain climb) and reads as disproportionately spiky against the
// default horizontal footprint. See project_cyclegear_rpi_routes.md memory.
const DEFAULT_FOOTPRINT_SCALE = 2;

// The white travel-position cone (WedgeTravelMarker/TerrainTravelMarker/
// PlanTravelMarker) was tuned as a fixed absolute size (radius 110, height
// 320) with no footprintScale dependency at all — fine at the default
// footprint, but on Rebecca's Private Idaho's much wider footprint (6x vs
// the default 2x) the same fixed-size cone reads as too small against the
// now-bigger map (Robin: "the white icon needs to be larger"). Scaled by
// the RATIO to the default, not footprintScale directly, so every Grand
// Tour climb (footprintScale = DEFAULT_FOOTPRINT_SCALE) gets exactly the
// same 110/320 it always has — only a larger override actually grows it.
function markerConeSize(footprintScale: number): [radius: number, height: number] {
  const ratio = footprintScale / DEFAULT_FOOTPRINT_SCALE;
  return [110 * ratio, 320 * ratio];
}

// Default Play-button duration (see the play effect below) — fixed
// regardless of route length, which is fine for the Grand Tour climbs
// (5-30km) but makes the travel marker look like it's zooming on Rebecca's
// Private Idaho's much longer routes (30-190km): at a flat 25s, Dollarhide
// (80.6km) covers ~3,223 m/s versus a typical ~20km mountain climb's
// ~800 m/s. Overridable per-instance via DebugScene's `playDurationS` prop
// — RpiRouteDetailClient.tsx computes one from each route's own real length
// so every RPI route (not just Dollarhide) plays back at a consistent,
// unrushed pace instead of a fixed wall-clock time. Untouched here, so
// every Grand Tour climb keeps its exact current 25s behaviour.
const DEFAULT_PLAY_DURATION_S = 25;

// Chequamegon/RPI-scale wedge zoom — climbs under this length (every Grand
// Tour climb, ~5-30km) stay exactly as before: fully framed, no zoom, no
// rotation ("side on projection, no zoom no rotation" — Robin, col-d'Ornon
// 2026-08-27). Longer events (30km+) get a zoom-in/out facility added on
// top of that same fixed side view — Robin (2026-09-05): "these longer
// events over 30km add the zoom feature. but... the side view projection
// is the only view. we do not rotate or spin around the wedge. just side
// view in and out" — so rotation stays off even for these.
const WEDGE_ZOOM_LENGTH_THRESHOLD_M = 30000;
// Width (metres of route) framed once fully zoomed in — independent of the
// route's total length, so a ~63km Chequamegon lap and a 190km Rebecca's
// Private Idaho route both zoom to roughly the same "readable gradient
// detail" scale rather than one over- or under-zooming relative to the
// other.
const WEDGE_ZOOM_WINDOW_M = 4000;
const WEDGE_ZOOM_MARGIN_X = 400;
const WEDGE_ZOOM_MARGIN_Y = 300;

// Smoothing slider's upper bound — fixed 1000m (1km) everywhere until now.
// Robin: on the much longer Rebecca's Private Idaho routes, 1km of
// smoothing isn't enough of a change to see a real difference relative to
// the route's own 30-190km scale. Overridable per-instance via DebugScene's
// `maxSmoothingM` prop, same pattern as footprintScale/playDurationS —
// every Grand Tour climb keeps its exact original 1000m cap.
const DEFAULT_MAX_SMOOTHING_M = 1000;

function useRouteData(slug: string, footprintScale: number, exaggerationMultiplier: number): RouteData | null {
  const [data, setData] = useState<RouteData | null>(null);
  useEffect(() => {
    setData(null);
    let cancelled = false;
    fetch(`/climbs/routes/${slug}.json`)
      .then((r) => r.json())
      .then((raw: { points: RoutePoint[] }) => {
        if (cancelled) return;
        const route = raw.points.map((p) => ({ ...p, x: p.x * footprintScale, z: p.z * footprintScale }));
        const lengthM = route[route.length - 1].distanceM;
        const totalAscentM = route.reduce((sum, p, i) => (i === 0 ? 0 : sum + Math.max(0, p.elevationM - route[i - 1].elevationM)), 0);
        // exaggerationMultiplier scales the already-computed (and already
        // ceiling-clamped, see computeExaggeration) value — a page-level
        // relief boost on top of the shared formula, not a replacement for
        // it. Defaults to 1 (a no-op) everywhere except Chequamegon, whose
        // very low elevation RANGE (86-170m) reads as flat even at
        // computeExaggeration's own 15x ceiling — see
        // CheqRouteDetailClient.tsx's CHEQ_EXAGGERATION_MULTIPLIER comment.
        const exaggeration = computeExaggeration(lengthM, totalAscentM) * exaggerationMultiplier;
        setData({ route, lengthM, totalAscentM, exaggeration, footprintScale });
      });
    return () => {
      cancelled = true;
    };
  }, [slug, footprintScale, exaggerationMultiplier]);
  return data;
}

// True absolute (sea-level) elevation is only required where the geometry
// has to align with something *else* built from that same absolute value --
// the real terrain mesh, in Route (3D terrain). Everywhere else (Wedge and
// Route flat map, plus all the bounds/markers/camera math that follows
// them) is baseline-anchored to the climb's own start instead, matching
// centreForState's 'wedge'/'route' handling in morphGeometry.ts -- a climb
// starting high up (e.g. Mont-Louis at 744m) used to render as a tall blank
// wall down to sea level before the profile even began. Plan is its own
// case: always flat, no elevation shown at all.
function elevationY(state: SceneState, mapStyle: MapStyle | undefined, elevM: number, startElevM: number, exaggeration: number): number {
  if (state === 'A') return 0;
  if (state === 'B' && mapStyle === 'terrain') return elevM * exaggeration;
  return (elevM - startElevM) * exaggeration;
}

// Each state's geometry lives in a totally different part of 3D space (C in
// particular: x=distance along [0, lengthM], z~0 — nowhere near A/B's x/z
// footprint) — the camera has to be reframed per state, not just once on
// mount, or switching state leaves the camera pointed at empty space where
// the old state used to be.
function stateBounds(rd: RouteData, state: SceneState, mapStyle?: MapStyle) {
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity, zMin = Infinity, zMax = -Infinity;
  const startElev = rd.route[0].elevationM;
  for (const p of rd.route) {
    const x = state === 'C' ? p.distanceM : p.x;
    const y = elevationY(state, mapStyle, p.elevationM, startElev, rd.exaggeration);
    const z = state === 'C' ? 0 : p.z;
    xMin = Math.min(xMin, x); xMax = Math.max(xMax, x);
    yMin = Math.min(yMin, y); yMax = Math.max(yMax, y);
    zMin = Math.min(zMin, z); zMax = Math.max(zMax, z);
  }
  const cx = (xMin + xMax) / 2, cy = (yMin + yMax) / 2, cz = (zMin + zMax) / 2;
  let diag = Math.hypot(xMax - xMin, yMax - yMin, zMax - zMin) || 1000;
  // Plan/Route show the basemap or terrain, which is padded ~35% wider than
  // the route's own bounding box (scripts/build-climb-basemaps.ts's
  // PAD_PCT) — frame for that wider extent, not just the tight route
  // corridor, or the default view reads as zoomed in relative to the map.
  if (state === 'A' || state === 'B') diag *= 1.7;
  return { cx, cy, cz, diag, yMin, yMax };
}

function RibbonMesh({
  rd,
  influences,
  smoothWindowM,
  visible,
}: {
  rd: RouteData;
  influences: [number, number];
  smoothWindowM: number;
  visible: boolean;
}) {
  // widthM feeds the ribbon MESH, which now only ever renders for Wedge
  // (Route-flat-map's button is gone everywhere, and Plan uses
  // RouteHighlight's thin gradient LINE, not this ribbon) — so unlike the
  // last time this was widened (30->40, 2026-08-13, which also affected
  // Plan/Route's road), this is cleanly scoped to just the Wedge chart
  // bands. Robin: "can we thicken the width of the wedge" (trialled on
  // col-de-sarenne 2026-08-26, rolled out everywhere 2026-08-27).
  const widthM = 500;
  // Pass rd.exaggeration explicitly rather than letting buildMorphGeometry
  // recompute its own from scratch — the two used to always agree (both
  // called computeExaggeration on the same lengthM/totalAscentM), but
  // rd.exaggeration can now carry a page-level exaggerationMultiplier
  // (DebugScene prop, see its own comment) that a from-scratch recompute
  // here wouldn't know about, which would make the Wedge ribbon disagree
  // with every other view's height scale.
  const { geometry, exaggeration, slots } = useMemo(() => buildMorphGeometry(rd.route, { widthM, exaggeration: rd.exaggeration }), [rd, widthM]);

  useEffect(() => {
    console.log('exaggeration:', exaggeration);
  }, [exaggeration]);

  // Only the colour attribute is rebuilt here — positions/normals/morph
  // targets (the expensive part) stay untouched, so dragging the smoothing
  // slider is cheap regardless of how often it fires.
  useEffect(() => {
    const gradients = smoothGradients(rd.route, smoothWindowM);
    // Muted colours to match the Plan/Route(terrain) gradient line, per
    // Robin: "copy the colours... to the wedge" (col-de-sarenne 2026-08-26,
    // rolled out everywhere 2026-08-27).
    const colors = buildRibbonColors(rd.route, slots, gradients, mutedGradientColour);
    const attr = geometry.getAttribute('color') as THREE.BufferAttribute;
    (attr.array as Float32Array).set(colors);
    attr.needsUpdate = true;
  }, [rd, slots, geometry, smoothWindowM]);

  return (
    // morphTargetInfluences set as a direct prop (not ref+useEffect): R3F
    // applies primitive props synchronously during commit, same phase as
    // `geometry`, so three.js's renderer never sees the mesh with morph
    // attributes but a still-undefined influences array — that gap is what
    // threw "objectInfluences.length" (three.js's WebGLMorphtargets reading
    // object.morphTargetInfluences before the old effect-based set ran).
    <mesh geometry={geometry} morphTargetInfluences={influences} visible={visible}>
      {/* Basic (unlit) so the bold green/yellow/red vertex colours render at
          their true, undimmed hex values — matching the flat Gear Calculator
          chart bars exactly — rather than being shaded by the scene's
          ambient/directional lights. Side-wall depth shading still comes
          through via the WALL_DARKEN multiplier already baked into the
          vertex colours themselves (buildRibbonColors), so it isn't lost. */}
      <meshBasicMaterial vertexColors side={THREE.DoubleSide} />
    </mesh>
  );
}

interface BasemapMeta {
  source: string;
  bounds: { xMin: number; xMax: number; zMin: number; zMax: number };
  // Content hash of the currently-published webp/terrain.json, folded into
  // their request URLs as a ?v= query param so a rebuild-in-place is never
  // stuck behind the R2 assets' own 1yr immutable cache for anyone who
  // already has the old version cached — see uploadBasemapToR2.ts's
  // IMMUTABLE_CACHE_CONTROL comment (found 2026-09-08 on leontica: a fixed
  // basemap stayed invisible in a browser that had cached the pre-fix one).
  // Undefined on any manifest predating this scheme; callers fall back to
  // the old unversioned URL, which still works, just isn't bustable.
  webpVersion?: string;
  terrainVersion?: string;
}

// Shared per-slug (BasemapPlane and TerrainMesh both need `source` and the
// version fields, and BasemapPlane additionally needs `bounds`) — fetches
// the sidecar JSON build-climb-basemaps.ts writes alongside each mosaic.
// This manifest itself is served short-cache (MANIFEST_CACHE_CONTROL, not
// immutable) precisely so its own webpVersion/terrainVersion are never
// stale for more than a few minutes. Cached raw (before footprintScale)
// same pattern as useTerrainData below, so multiple footprintScale values
// (shouldn't happen for one slug, but matches the existing convention) each
// get their own correctly-scaled bounds off one shared fetch.
const basemapMetaPromises = new Map<string, Promise<any>>();
function useBasemapMeta(slug: string, footprintScale: number): BasemapMeta | null {
  const [meta, setMeta] = useState<BasemapMeta | null>(null);
  useEffect(() => {
    setMeta(null);
    if (!basemapMetaPromises.has(slug)) {
      basemapMetaPromises.set(slug, fetch(`${BASEMAP_BASE_URL}/${slug}.json`).then((r) => r.json()));
    }
    basemapMetaPromises.get(slug)!.then((d) => {
      const b = d.bounds;
      setMeta({
        source: d.source,
        bounds: { xMin: b.xMin * footprintScale, xMax: b.xMax * footprintScale, zMin: b.zMin * footprintScale, zMax: b.zMax * footprintScale },
        webpVersion: d.webpVersion,
        terrainVersion: d.terrainVersion,
      });
    });
  }, [slug, footprintScale]);
  return meta;
}

// Raw basemap image, cached per slug+version so BasemapPlane and TerrainMesh
// (both of which need it) decode it once between them rather than twice,
// and so a version bump (see BasemapMeta.webpVersion) fetches a fresh copy
// instead of reusing whatever this tab already decoded for the old URL.
const basemapImagePromises = new Map<string, Promise<HTMLImageElement>>();
function loadBasemapImage(slug: string, webpVersion: string | undefined): Promise<HTMLImageElement> {
  const key = `${slug}:${webpVersion ?? ''}`;
  if (!basemapImagePromises.has(key)) {
    basemapImagePromises.set(
      key,
      new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.crossOrigin = 'anonymous';
        img.src = `${BASEMAP_BASE_URL}/${slug}.webp${webpVersion ? `?v=${webpVersion}` : ''}`;
      })
    );
  }
  return basemapImagePromises.get(key)!;
}

// Every other OpenTopoMap-sourced climb (Chequamegon included) renders at
// real OpenTopoMap colour since 2026-09-08 — Robin compared it directly
// against a live opentopomap.org window and asked for the true colours back
// sitewide. Chequamegon's own 3 routes are the one deliberate exception:
// Robin asked to keep just these back at the earlier muted/darkened look
// (originally applied to every OpenTopoMap climb, see git history for the
// removed desaturateGreens sitewide version) rather than the raw green.
const DARKENED_SLUGS = new Set(['cheq-40', 'cheq-40-pro', 'cheq-short-fat']);

// Chequamegon's landmark ticks/labels were technically rendering (Robin,
// 2026-09-08, first read "no markers visible" — confirmed by zooming into
// a screenshot that they were there, just tiny) but unreadable at the
// default camera framing: these courses are 25-67km, footprintScale stays
// at the site's own default 2 (deliberately NOT widened like RPI's 6 — see
// CHEQ_FOOTPRINT_SCALE's own comment, widening would flatten the already-
// subtle terrain relief further), so the camera has to pull back much
// further than a typical 10-20km Grand Tour climb to frame the whole
// route, shrinking every fixed-world-size marker in the process. Boosts
// just the named-landmark ticks (not the plain km ticks) for these slugs
// specifically, rather than a general length-based scale-up that would
// also affect RPI's already-tuned (and untested against this change)
// markers.
const WIDE_LANDMARK_SLUGS = new Set(['cheq-40', 'cheq-40-pro', 'cheq-short-fat']);
const WIDE_LANDMARK_BOOST = 1.4;
// Height tiers town markers cycle through by their fixed position in
// LANDMARKS[slug] (see the tier assignment in RouteMarkers' markers
// useMemo) — module-level so it's available there, not just in the render
// loop that reads it further down.
const TOWN_TIER_HEIGHTS = [1500, 2250, 3000];

// OpenTopoMap's own vegetation fill is a much more saturated lime-green than
// IGN España's. Two things tried first and rejected: a flat per-channel
// colour multiply on the material only scales a colour, doesn't desaturate
// it, and wasn't enough of a change; Canvas 2D's built-in `filter` (saturate/
// hue-rotate) is the "correct" API for this but silently no-ops in Safari
// (26.4) — confirmed by sampling identical pixel values with and without a
// filter set, even on a plain fillRect. Manual per-pixel HSL adjustment
// (getImageData/putImageData, no `filter` dependency) is what actually
// works, tuned by eye against a live Vuelta (IGN) screenshot: cut saturation
// hard, darken, and shift hue toward yellow/brown, but ONLY for green-range
// hues, so blue lakes and grey/brown roads (already fine) aren't touched.
const GREEN_HUE_MIN = 55 / 360;
const GREEN_HUE_MAX = 175 / 360;
const GREEN_SATURATION_MULT = 0.45;
const GREEN_LIGHTNESS_MULT = 0.8;
const GREEN_HUE_SHIFT = -0.025;

function hueToRgbChannel(p: number, q: number, t: number): number {
  if (t < 0) t += 1;
  if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
  return p;
}

// Mutates `imgData` in place, muting only green-hued pixels — see the
// GREEN_* constants' comment above for why this exists instead of Canvas
// 2D's `filter`.
function desaturateGreens(imgData: ImageData): void {
  const d = imgData.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    if (max === min) continue; // pure grey — no hue to test or touch
    const delta = max - min;
    let h: number;
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h /= 6;
    if (h < 0) h += 1;
    if (h < GREEN_HUE_MIN || h > GREEN_HUE_MAX) continue; // leave water/roads/labels alone
    const l = (max + min) / 2;
    const s = (l > 0.5 ? delta / (2 - max - min) : delta / (max + min)) * GREEN_SATURATION_MULT;
    const newL = Math.max(0, Math.min(1, l * GREEN_LIGHTNESS_MULT));
    const newH = h + GREEN_HUE_SHIFT;
    const q = newL < 0.5 ? newL * (1 + s) : newL + s - newL * s;
    const p = 2 * newL - q;
    d[i] = Math.round(hueToRgbChannel(p, q, newH + 1 / 3) * 255);
    d[i + 1] = Math.round(hueToRgbChannel(p, q, newH) * 255);
    d[i + 2] = Math.round(hueToRgbChannel(p, q, newH - 1 / 3) * 255);
  }
}

// `webpVersion` is `null` while the manifest (useBasemapMeta) hasn't
// resolved yet — deliberately fetches nothing during that window rather
// than guessing, so a slow/cold manifest fetch can't cause a wasted
// unversioned request immediately followed by a versioned refetch once it
// resolves. `''` (falsy but not null) means "meta resolved, no version on
// this manifest" — fetch unversioned deliberately, not because it's still
// loading.
function useBasemapTexture(slug: string, webpVersion: string | null): THREE.Texture | null {
  const [texture, setTexture] = useState<THREE.Texture | null>(null);
  useEffect(() => {
    setTexture(null);
    if (webpVersion === null) return;
    let cancelled = false;
    loadBasemapImage(slug, webpVersion || undefined).then((img) => {
      if (cancelled) return;
      let tex: THREE.Texture;
      if (DARKENED_SLUGS.has(slug)) {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, 0, 0);
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        desaturateGreens(imgData);
        ctx.putImageData(imgData, 0, 0);
        tex = new THREE.CanvasTexture(canvas);
      } else {
        tex = new THREE.Texture(img);
        tex.needsUpdate = true;
      }
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 16; // three.js clamps to the hardware max automatically
      setTexture(tex);
    });
    return () => {
      cancelled = true;
    };
  }, [slug, webpVersion]);
  return texture;
}

// Basemap ground plane (Phase 2.2) — only meaningful in Plan view; the
// tasksheet fades it out through the A->B morph, but this debug tool only
// has discrete states, so it's a hard show/hide tied to `visible`.
function BasemapPlane({ slug, visible, footprintScale }: { slug: string; visible: boolean; footprintScale: number }) {
  const meta = useBasemapMeta(slug, footprintScale);
  const texture = useBasemapTexture(slug, meta ? meta.webpVersion ?? '' : null);

  if (!meta || !texture) return null;
  const { bounds } = meta;
  const w = bounds.xMax - bounds.xMin;
  const h = bounds.zMax - bounds.zMin;
  const cx = (bounds.xMin + bounds.xMax) / 2;
  const cz = (bounds.zMin + bounds.zMax) / 2;

  return (
    <mesh position={[cx, -0.02, cz]} rotation={[-Math.PI / 2, 0, 0]} visible={visible}>
      <planeGeometry args={[w, h]} />
      <meshBasicMaterial map={texture} />
    </mesh>
  );
}

interface TerrainData {
  gridN: number;
  bounds: { xMin: number; xMax: number; zMin: number; zMax: number };
  elevations: number[][];
}

// Shared per-slug so every consumer (TerrainMesh, RouteHighlight,
// SceneControls) reads the exact same data — one fetch each, cached by
// slug, rather than risking independently-loaded copies drifting apart.
const terrainPromises = new Map<string, Promise<TerrainData>>();
// `terrainVersion` follows the same null-gate convention as webpVersion in
// useBasemapTexture above — `null` means "meta hasn't resolved yet, don't
// fetch"; `''` means "resolved, no version on this manifest, fetch
// unversioned".
function useTerrainData(slug: string, footprintScale: number, terrainVersion: string | null): TerrainData | null {
  const [terrain, setTerrain] = useState<TerrainData | null>(null);
  useEffect(() => {
    setTerrain(null);
    if (terrainVersion === null) return;
    const key = `${slug}:${terrainVersion}`;
    if (!terrainPromises.has(key)) {
      const url = `${BASEMAP_BASE_URL}/${slug}.terrain.json${terrainVersion ? `?v=${terrainVersion}` : ''}`;
      terrainPromises.set(key, fetch(url).then((r) => r.json()));
    }
    terrainPromises.get(key)!.then((t) => {
      // Same footprintScale as useRouteData — bounds only, so the terrain
      // mesh/skirt grow in step with the route's now-wider x/z. Grid
      // elevations (the height data) are untouched. Scaled about the
      // coordinate origin (0,0) — the same pivot useRouteData scales route
      // x/z about — not the bounds' own center, since those two centers
      // aren't generally the same point (the terrain is padded asymmetrically
      // around the route) and scaling about different pivots would shift the
      // route relative to the terrain instead of keeping them aligned.
      const { xMin, xMax, zMin, zMax } = t.bounds;
      setTerrain({
        ...t,
        bounds: {
          xMin: xMin * footprintScale,
          xMax: xMax * footprintScale,
          zMin: zMin * footprintScale,
          zMax: zMax * footprintScale,
        },
      });
    });
  }, [slug, footprintScale, terrainVersion]);
  return terrain;
}

// Bilinear sample of the terrain heightmap at world (x,z) — this is what
// lets the highlight line sit exactly on the rendered terrain surface
// rather than at the GPX's own (independently-sourced) elevation, which
// doesn't precisely agree with the DEM at every point.
function terrainElevationAt(terrain: TerrainData, x: number, z: number): number {
  const { gridN, bounds, elevations } = terrain;
  const fx = ((x - bounds.xMin) / (bounds.xMax - bounds.xMin)) * (gridN - 1);
  const fz = ((z - bounds.zMin) / (bounds.zMax - bounds.zMin)) * (gridN - 1);
  const col0 = Math.max(0, Math.min(gridN - 2, Math.floor(fx)));
  const row0 = Math.max(0, Math.min(gridN - 2, Math.floor(fz)));
  const tx = Math.min(1, Math.max(0, fx - col0));
  const tz = Math.min(1, Math.max(0, fz - row0));
  const e00 = elevations[row0][col0];
  const e10 = elevations[row0][col0 + 1];
  const e01 = elevations[row0 + 1][col0];
  const e11 = elevations[row0 + 1][col0 + 1];
  return e00 * (1 - tx) * (1 - tz) + e10 * tx * (1 - tz) + e01 * (1 - tx) * tz + e11 * tx * tz;
}

// PROOF OF CONCEPT terrain relief (2026-08-12) — not a tasksheet phase, see
// project_cyclegear_climb_3d.md memory. Displaces a plane grid by real
// elevation sampled from free Terrarium DEM tiles (scripts/build-climb-
// terrain.ts), draped with the same basemap texture. Only shown in Route
// (state B) — Plan stays conceptually flat per the original design.
function TerrainMesh({ slug, rd, visible }: { slug: string; rd: RouteData; visible: boolean }) {
  const meta = useBasemapMeta(slug, rd.footprintScale);
  const terrain = useTerrainData(slug, rd.footprintScale, meta ? meta.terrainVersion ?? '' : null);
  const texture = useBasemapTexture(slug, meta ? meta.webpVersion ?? '' : null);

  const geometry = useMemo(() => {
    if (!terrain) return null;
    const { gridN, bounds, elevations } = terrain;
    const geo = new THREE.PlaneGeometry(bounds.xMax - bounds.xMin, bounds.zMax - bounds.zMin, gridN - 1, gridN - 1);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position;
    for (let row = 0; row < gridN; row++) {
      for (let col = 0; col < gridN; col++) {
        const idx = row * gridN + col;
        pos.setY(idx, elevations[row][col] * rd.exaggeration);
      }
    }
    pos.needsUpdate = true;
    geo.computeVertexNormals();
    return geo;
  }, [terrain, rd]);

  if (!terrain || !geometry || !texture) return null;
  const cx = (terrain.bounds.xMin + terrain.bounds.xMax) / 2;
  const cz = (terrain.bounds.zMin + terrain.bounds.zMax) / 2;

  return (
    <mesh geometry={geometry} position={[cx, 0, cz]} visible={visible}>
      <meshLambertMaterial map={texture} side={THREE.DoubleSide} />
    </mesh>
  );
}

// Solid grey walls around the terrain's perimeter (plus a bottom cap) —
// the terrain itself is a single displaced plane with no thickness, so from
// a low/side camera angle you could previously look straight past its edge
// and see the flat basemap plane, contour lines, and route markers floating
// underneath in empty space. This closes it into a "terrain in a box" —
// walls drop from each boundary vertex's actual (elevation-displaced)
// height down to a shared flat base well below the lowest point.
function TerrainSkirt({ slug, rd, visible }: { slug: string; rd: RouteData; visible: boolean }) {
  const meta = useBasemapMeta(slug, rd.footprintScale);
  const terrain = useTerrainData(slug, rd.footprintScale, meta ? meta.terrainVersion ?? '' : null);
  const geometry = useMemo(() => {
    if (!terrain) return null;
    const { gridN, bounds, elevations } = terrain;
    let minY = Infinity;
    for (const row of elevations) for (const e of row) minY = Math.min(minY, e * rd.exaggeration);
    const baseY = minY - 600;

    const xAt = (col: number) => bounds.xMin + (col / (gridN - 1)) * (bounds.xMax - bounds.xMin);
    const zAt = (row: number) => bounds.zMin + (row / (gridN - 1)) * (bounds.zMax - bounds.zMin);
    const yAt = (row: number, col: number) => elevations[row][col] * rd.exaggeration;

    // Perimeter walked in order (top edge, right edge, bottom edge, left
    // edge) so consecutive points are always adjacent — each pair becomes
    // one wall quad, wrapping back to point 0 at the end to close the loop.
    const perim: { x: number; z: number; y: number }[] = [];
    for (let col = 0; col < gridN; col++) perim.push({ x: xAt(col), z: zAt(0), y: yAt(0, col) });
    for (let row = 1; row < gridN; row++) perim.push({ x: xAt(gridN - 1), z: zAt(row), y: yAt(row, gridN - 1) });
    for (let col = gridN - 2; col >= 0; col--) perim.push({ x: xAt(col), z: zAt(gridN - 1), y: yAt(gridN - 1, col) });
    for (let row = gridN - 2; row >= 1; row--) perim.push({ x: xAt(0), z: zAt(row), y: yAt(row, 0) });

    const positions: number[] = [];
    const n = perim.length;
    for (let i = 0; i < n; i++) {
      const a = perim[i];
      const b = perim[(i + 1) % n];
      positions.push(a.x, a.y, a.z, b.x, b.y, b.z, b.x, baseY, b.z);
      positions.push(a.x, a.y, a.z, b.x, baseY, b.z, a.x, baseY, a.z);
    }

    // Bottom cap, so looking up from below (or a very low grazing angle)
    // still finds a solid floor rather than the open underside.
    positions.push(bounds.xMin, baseY, bounds.zMin, bounds.xMax, baseY, bounds.zMin, bounds.xMax, baseY, bounds.zMax);
    positions.push(bounds.xMin, baseY, bounds.zMin, bounds.xMax, baseY, bounds.zMax, bounds.xMin, baseY, bounds.zMax);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    return geo;
  }, [terrain, rd]);

  if (!geometry) return null;
  return (
    <mesh geometry={geometry} visible={visible}>
      <meshBasicMaterial color="#3c3c3c" side={THREE.DoubleSide} />
    </mesh>
  );
}

// A thick red stroke along the centreline, sitting just above the surface
// underneath it — makes the route legible against the pale basemap in Plan
// and against the terrain now shown in Route too, without fighting the
// green/amber/red gradient fill for attention. In Route mode this follows
// the *terrain's* own elevation, not the GPX's — the two are independent
// data sources that don't precisely agree at every point, so anchoring to
// the GPX left the line intermittently buried under the rendered terrain
// surface.
// The route line doubles as the "you are here" indicator: white from the
// start up to the current travel position, red from there to the summit —
// replaces an earlier separate floating arrow marker (removed) with a
// simpler progress-along-the-climb read. `travelM` splits the line at an
// exact interpolated point (not just the nearest sampled route vertex) so
// the white/red seam tracks the travel slider smoothly rather than jumping
// vertex-to-vertex.
function RouteHighlight({
  rd,
  slug,
  state,
  mapStyle,
  smoothWindowM,
  highlightOffsetScale = 1,
}: {
  rd: RouteData;
  slug: string;
  state: SceneState;
  mapStyle: MapStyle;
  smoothWindowM: number;
  /** Multiplies the computed highlightOffset below — see its own comment.
   *  Added for UCI Worlds Montréal 2026 (2026-09-18): its footprintScale
   *  (5, like RPI) AND a 2x exaggerationMultiplier (like Chequamegon)
   *  compound in that formula, producing a much bigger margin than either
   *  page needed on its own — visibly floating the route line above the
   *  terrain (Robin: "hovering in the air above the map"). Montréal's
   *  terrain is gentle/urban (unlike RPI's rugged mountain grid cells the
   *  formula was tuned against), so the real per-cell disagreement this
   *  margin guards against is small here regardless of how large
   *  `exaggeration` is — scaling it down is safe for this route without
   *  touching the shared default other pages still rely on. */
  highlightOffsetScale?: number;
}) {
  const meta = useBasemapMeta(slug, rd.footprintScale);
  const terrain = useTerrainData(slug, rd.footprintScale, meta ? meta.terrainVersion ?? '' : null);
  // Fixed absolute margin (was a bare 15 everywhere below) to lift the
  // highlight line clear of whatever surface it's drawn over. polygonOffset
  // on the <Line> below handles genuine depth-buffer z-fighting; this
  // separate margin is for a DIFFERENT failure mode Robin caught by eye on
  // Rebecca's Private Idaho's most rugged sections (76-81km on Fully Loaded
  // Long Name, his own diagnosis: "maybe the terrain is above the route line
  // along these sections" — correct): the terrain mesh triangulates
  // piecewise-linear between its 96x96 grid nodes (each cell ~800m+ of real
  // ground on these much larger routes), while the line's own elevation
  // comes from a separate bilinear sample (terrainElevationAt) at its exact
  // position — the two interpolation methods can disagree within a single
  // coarse cell on sharply-creased real terrain, and whatever that raw-metre
  // disagreement is gets multiplied by `exaggeration` before this margin is
  // even added, so exaggeration — not footprintScale — is the more direct
  // driver of how much clearance is actually needed.
  //
  // Originally gated on footprintScale alone (only RPI changes it), which
  // silently missed Chequamegon: same symptom on cheq-40 (Robin, 2026-09-05:
  // "the route is not always showing on top of the 3d map... we had this
  // issue on rebeccas 3ds") because Chequamegon keeps the DEFAULT footprint
  // but boosts exaggeration a different way — CHEQ_EXAGGERATION_MULTIPLIER
  // (CheqRouteDetailClient.tsx) multiplies computeExaggeration's own
  // 15x-clamped output, reaching a FINAL exaggeration of 30 on cheq-40 (its
  // raw computeExaggeration already clamps to the 15x ceiling on its own,
  // ×2) — double RPI's own 15x ceiling that originally justified this fix,
  // so it needed it more, not less. Re-deriving computeExaggeration's own
  // (pre-multiplier) output and comparing catches any such page-level boost
  // generically, not just RPI's specific footprintScale one, while every
  // Grand Tour climb (footprintScale=DEFAULT, no multiplier applied
  // anywhere) still gets its exact original, already-tuned 15.
  const baseExaggeration = computeExaggeration(rd.lengthM, rd.totalAscentM);
  const exaggerationBoosted = rd.exaggeration > baseExaggeration + 0.01;
  const highlightOffset =
    (rd.footprintScale === DEFAULT_FOOTPRINT_SCALE && !exaggerationBoosted
      ? 15
      : 15 * (rd.footprintScale / DEFAULT_FOOTPRINT_SCALE) * (rd.exaggeration / 3)) * highlightOffsetScale;
  const points = useMemo(() => {
    if (state === 'C') return null;
    // Route (flat map) is no longer reachable via the UI (its button was
    // removed sitewide — see STOPS in ClimbDetailClient.tsx), but this
    // component's props aren't statically guaranteed to exclude it.
    if (state === 'B' && mapStyle === 'flat') return null;
    if (state === 'B') {
      if (mapStyle === 'terrain') {
        if (!terrain) return null;
        return rd.route.map((p) => new THREE.Vector3(p.x, terrainElevationAt(terrain, p.x, p.z) * rd.exaggeration + highlightOffset, p.z));
      }
      return rd.route.map((p) => new THREE.Vector3(p.x, p.elevationM * rd.exaggeration + highlightOffset, p.z));
    }
    return rd.route.map((p) => new THREE.Vector3(p.x, highlightOffset, p.z));
  }, [rd, state, mapStyle, terrain, highlightOffset]);

  // One flat colour per route point via the same colourForGradient bands
  // the Wedge/Route-flat ribbon uses. Smoothing window is the same live
  // `smoothWindowM` slider value the ribbon uses (Robin: "we will need the
  // smoothing slider on this screen too") rather than a fixed
  // FOLLOW_SMOOTH_M — see the smoothingSliderVisible gate below, which
  // shows that control on this view too.
  const gradColors = useMemo(() => {
    return smoothGradients(rd.route, smoothWindowM).map((g) => mutedGradientColour(g));
  }, [rd, smoothWindowM]);

  if (!points) return null;

  // Whole-route gradient line, no travelled/not-travelled split — Robin:
  // "can we not paint the route in yellow after we have passed through it,
  // stays the same gradient colours". Covers Plan too (Robin: "copy the
  // route colours, and white marker over to the plan view"), not just
  // Route (3D terrain) — the only two states `points` is ever non-null for.
  // A dedicated white marker (PlanTravelMarker/TerrainTravelMarker) is the
  // position indicator on these views instead of a colour split.
  // polygonOffset (not just the world-space highlightOffset above) is what
  // actually fixes the z-fighting robustly regardless of scale: a world-unit
  // gap is a guess at how much separation the depth buffer can resolve at a
  // given camera distance, and that guess kept needing to grow as Rebecca's
  // Private Idaho's scale grew (15 -> 45, still visibly dashed on Robin's
  // real screenshot at 76.7km). Depth-buffer polygon offset nudges the
  // rendered depth directly, independent of world-space distance or scale,
  // which is the standard fix for a line/decal meant to sit right on a
  // surface without genuinely being pulled off it in world space.
  return points.length > 1 ? (
    <Line
      points={points}
      vertexColors={gradColors}
      lineWidth={6.4}
      transparent
      opacity={0.95}
      polygonOffset
      polygonOffsetFactor={-4}
      polygonOffsetUnits={-4}
    />
  ) : null;
}

// Horizontal reference lines at start and summit altitude, offset to the
// side of the ribbon (not through it) so the total rise between them reads
// clearly at a glance.
function WedgeAltitudeLines({ rd, state, endLabel }: { rd: RouteData; state: SceneState; endLabel: string }) {
  const startElev = rd.route[0].elevationM;
  const endElev = rd.route[rd.route.length - 1].elevationM;
  // Relative to the wedge's own baseline-anchored geometry (see
  // centreForState) -- startY is always 0 by construction; the true
  // altitude is still shown in the label text, just not the line height.
  const startY = 0;
  const endY = (endElev - startElev) * rd.exaggeration;
  const zOffset = -80;
  const labelX = -600;

  if (state !== 'C') return null;

  return (
    <>
      <Line points={[[0, startY, zOffset], [rd.lengthM, startY, zOffset]]} color="#999" lineWidth={1.2} dashed dashSize={200} gapSize={150} />
      <Line points={[[0, endY, zOffset], [rd.lengthM, endY, zOffset]]} color="#999" lineWidth={1.2} dashed dashSize={200} gapSize={150} />
      <Billboard position={[labelX, startY, zOffset]}>
        <Text fontSize={180} color="#fff" anchorX="right" anchorY="middle" outlineWidth={3} outlineColor="#000">
          {`${Math.round(startElev)}m start`}
        </Text>
      </Billboard>
      <Billboard position={[labelX, endY, zOffset]}>
        <Text fontSize={180} color="#fff" anchorX="right" anchorY="middle" outlineWidth={3} outlineColor="#000">
          {`${Math.round(endElev)}m ${endLabel.toLowerCase()}`}
        </Text>
      </Billboard>
    </>
  );
}

// Wedge-only "you are here" marker — RouteHighlight's white/red split line
// doesn't apply to the wedge (it's a straightened distance profile, not the
// turning route), so this is the only travel-position indicator there. A
// plain opaque cone rather than the Plan/Route views' billboarded arrow
// texture: the wedge is generally viewed from one fairly consistent angle,
// so it doesn't need to face the camera, and an opaque mesh sidesteps the
// whole alphaTest/transparent-queue class of bugs that texture ran into.
function WedgeTravelMarker({ rd, state, travelM }: { rd: RouteData; state: SceneState; travelM: number }) {
  if (state !== 'C') return null;
  const y = (smoothedElevationAt(rd, travelM, FOLLOW_SMOOTH_M) - rd.route[0].elevationM) * rd.exaggeration;
  const [radius, height] = markerConeSize(rd.footprintScale);
  // Knocked-back white to match the muted gradient ribbon (per Robin: "copy
  // the colours and marker to the wedge").
  //
  // depthTest/renderOrder (Robin, 2026-08-31, Harriman around 50km): the
  // ribbon fill still renders its z=0 face across the marker where the
  // profile dips below the start elevation, hiding it. Wedge's camera is
  // permanently fixed side-on ("no zoom no rotation" — see wedgeCamZ), so
  // there's no legitimate angle where the ribbon should be allowed to
  // occlude this marker — it always belongs on top of the ribbon surface,
  // not just usually.
  return (
    <mesh position={[travelM, y + height / 2, 0]} rotation={[Math.PI, 0, 0]} renderOrder={999}>
      <coneGeometry args={[radius, height, 16]} />
      <meshBasicMaterial color={MUTED_WHITE} depthTest={false} />
    </mesh>
  );
}

// Same cone as WedgeTravelMarker but white, for the Route (3D terrain) view,
// since RouteHighlight's ahead-line no longer doubles as the position
// indicator once it's coloured by gradient instead of by
// travelled/not-travelled. Samples the terrain DEM directly (not
// positionAtDistance, which drives its elevation from the GPX's own
// smoothed elevation, not the terrain surface) — same terrainElevationAt
// lookup RouteHighlight's own terrain-mode points use, so the marker sits
// on the same surface the line and mesh are already drawn on.
function TerrainTravelMarker({ rd, slug, state, mapStyle, travelM }: { rd: RouteData; slug: string; state: SceneState; mapStyle: MapStyle; travelM: number }) {
  const meta = useBasemapMeta(slug, rd.footprintScale);
  const terrain = useTerrainData(slug, rd.footprintScale, meta ? meta.terrainVersion ?? '' : null);
  if (state !== 'B' || mapStyle !== 'terrain' || !terrain) return null;
  const { route } = rd;
  let lo = 0;
  while (lo < route.length - 2 && route[lo + 1].distanceM < travelM) lo++;
  const p0 = route[lo];
  const p1 = route[Math.min(route.length - 1, lo + 1)];
  const f = p1.distanceM > p0.distanceM ? (travelM - p0.distanceM) / (p1.distanceM - p0.distanceM) : 0;
  const x = p0.x + (p1.x - p0.x) * f;
  const z = p0.z + (p1.z - p0.z) * f;
  const y = terrainElevationAt(terrain, x, z) * rd.exaggeration;
  const [radius, height] = markerConeSize(rd.footprintScale);
  return (
    <mesh position={[x, y + height / 2, z]} rotation={[Math.PI, 0, 0]}>
      <coneGeometry args={[radius, height, 16]} />
      <meshBasicMaterial color={MUTED_WHITE} />
    </mesh>
  );
}

// Same white cone as TerrainTravelMarker, for the Plan view. Plan's route
// sits on a fixed flat y=15 (see RouteHighlight's own `points` computation
// for state 'A') rather than a terrain lookup, so no useTerrainData
// dependency needed here.
function PlanTravelMarker({ rd, state, travelM }: { rd: RouteData; state: SceneState; travelM: number }) {
  if (state !== 'A') return null;
  const { route } = rd;
  let lo = 0;
  while (lo < route.length - 2 && route[lo + 1].distanceM < travelM) lo++;
  const p0 = route[lo];
  const p1 = route[Math.min(route.length - 1, lo + 1)];
  const f = p1.distanceM > p0.distanceM ? (travelM - p0.distanceM) / (p1.distanceM - p0.distanceM) : 0;
  const x = p0.x + (p1.x - p0.x) * f;
  const z = p0.z + (p1.z - p0.z) * f;
  const [radius, height] = markerConeSize(rd.footprintScale);
  return (
    <mesh position={[x, 15 + height / 2, z]} rotation={[Math.PI, 0, 0]}>
      <coneGeometry args={[radius, height, 16]} />
      <meshBasicMaterial color={MUTED_WHITE} />
    </mesh>
  );
}

interface WedgeMarker {
  distanceM: number;
  label: string;
  kind: 'km' | 'town';
  // Fixed height tier for 'town' markers, by the landmark's own position in
  // LANDMARKS[slug] — see RouteMarkers' markers useMemo. Undefined for 'km'.
  tier?: number;
}

function elevationAtDistance(rd: RouteData, distanceM: number): number {
  const { route } = rd;
  let lo = 0;
  while (lo < route.length - 2 && route[lo + 1].distanceM < distanceM) lo++;
  const p0 = route[lo];
  const p1 = route[Math.min(route.length - 1, lo + 1)];
  const f = p1.distanceM > p0.distanceM ? (distanceM - p0.distanceM) / (p1.distanceM - p0.distanceM) : 0;
  return p0.elevationM + (p1.elevationM - p0.elevationM) * f;
}

// Interpolates the route's own per-point gradientPct (Phase 1's centred
// finite-difference, same figure used everywhere else in the pipeline) —
// not re-derived here, just sampled at the slider's current position.
function gradientAtDistance(rd: RouteData, distanceM: number): number {
  const { route } = rd;
  let lo = 0;
  while (lo < route.length - 2 && route[lo + 1].distanceM < distanceM) lo++;
  const p0 = route[lo];
  const p1 = route[Math.min(route.length - 1, lo + 1)];
  const f = p1.distanceM > p0.distanceM ? (distanceM - p0.distanceM) / (p1.distanceM - p0.distanceM) : 0;
  return p0.gradientPct + (p1.gradientPct - p0.gradientPct) * f;
}

// How far to average over when "following the track" (camera flyTo target
// + the yellow travel markers) or reading the live gradient for the gear
// panel — the raw route is real GPX/DEM data resampled every ~15-30m with
// genuine small curvature/elevation noise, which read as jumpy camera
// motion and flickering gear badges when sampled point-by-point at travel
// speed. Doesn't touch the route LINE itself (RouteHighlight/ribbon still
// render full detail) — only these "where are we right now" queries.
const FOLLOW_SMOOTH_M = 200;

// Time constant (ms) for easing the camera toward flyTo's target during
// autoplay — FOLLOW_SMOOTH_M smooths *where* that target sits along the
// route, but says nothing about how the camera gets there frame to frame.
// Without this, flyTo teleports straight to the newly computed position on
// every RAF tick, so any residual noise (notably the terrain-clearance
// lookup, a raw single-point DEM sample under the camera's own x/z, not
// averaged the way the route target's elevation is) reads as visible
// jolting rather than smooth travel. Manual slider drags still call the
// unsmoothed flyTo directly — instant response is what you want there.
const FLY_SMOOTH_TAU_MS = 220;

// Trapezoidal average of elevation over [distanceM-half, distanceM+half],
// not just an interpolated point sample — same reasoning as
// lib/climbs/morphGeometry.ts's smoothGradients, but averaging elevation
// itself rather than deriving a slope, since this feeds a Y position that
// needs to move smoothly, not a colour band.
function smoothedElevationAt(rd: RouteData, distanceM: number, windowM: number): number {
  if (windowM <= 0) return elevationAtDistance(rd, distanceM);
  const { route } = rd;
  const total = route[route.length - 1].distanceM;
  const d0 = Math.max(0, distanceM - windowM / 2);
  const d1 = Math.min(total, distanceM + windowM / 2);
  if (d1 <= d0) return elevationAtDistance(rd, distanceM);

  let lo = 0;
  while (lo < route.length - 2 && route[lo + 1].distanceM < d0) lo++;
  let sum = 0;
  let span = 0;
  let prevD = d0;
  let prevE = elevationAtDistance(rd, d0);
  for (let i = lo; i < route.length && route[i].distanceM < d1; i++) {
    if (route[i].distanceM > prevD) {
      sum += ((prevE + route[i].elevationM) / 2) * (route[i].distanceM - prevD);
      span += route[i].distanceM - prevD;
      prevD = route[i].distanceM;
      prevE = route[i].elevationM;
    }
  }
  const endE = elevationAtDistance(rd, d1);
  if (d1 > prevD) {
    sum += ((prevE + endE) / 2) * (d1 - prevD);
    span += d1 - prevD;
  }
  return span > 0 ? sum / span : elevationAtDistance(rd, distanceM);
}

// Same window, but as a slope (endpoint elevation difference / span) rather
// than an average — this is what should feed the gear-achievability panel,
// same technique as smoothGradients just as a single-point query.
function smoothedGradientAt(rd: RouteData, distanceM: number, windowM: number): number {
  if (windowM <= 0) return gradientAtDistance(rd, distanceM);
  const total = rd.route[rd.route.length - 1].distanceM;
  const d0 = Math.max(0, distanceM - windowM / 2);
  const d1 = Math.min(total, distanceM + windowM / 2);
  const span = d1 - d0;
  if (span < 1e-6) return gradientAtDistance(rd, distanceM);
  return ((elevationAtDistance(rd, d1) - elevationAtDistance(rd, d0)) / span) * 100;
}

// Position at a given distance-along-route, per state: Wedge is a straight
// line along x (its whole point); Plan/Route follow the road's real (x,z),
// only differing in y (flat vs raised). y uses the smoothed elevation (see
// FOLLOW_SMOOTH_M above) so the camera/markers don't bob with every small
// real elevation bump; x/z stay exact so the tracked point never drifts
// off the visible route line.
function positionAtDistance(rd: RouteData, distanceM: number, state: SceneState, mapStyle?: MapStyle): { x: number; y: number; z: number } {
  const { route } = rd;
  const elev = smoothedElevationAt(rd, distanceM, FOLLOW_SMOOTH_M);
  const startElev = route[0].elevationM;
  if (state === 'C') return { x: distanceM, y: elevationY(state, mapStyle, elev, startElev, rd.exaggeration), z: 0 };
  let lo = 0;
  while (lo < route.length - 2 && route[lo + 1].distanceM < distanceM) lo++;
  const p0 = route[lo];
  const p1 = route[Math.min(route.length - 1, lo + 1)];
  const f = p1.distanceM > p0.distanceM ? (distanceM - p0.distanceM) / (p1.distanceM - p0.distanceM) : 0;
  return { x: p0.x + (p1.x - p0.x) * f, y: elevationY(state, mapStyle, elev, startElev, rd.exaggeration), z: p0.z + (p1.z - p0.z) * f };
}

// Kilometre ticks (each carrying both distance and altitude) + any curated
// town landmarks for this slug (LANDMARKS table above — climbs without an
// entry still get start/summit km markers, just no town names). Shown in
// all three states — Plan included, even though it has the basemap's own
// place-name labels too, since the km/altitude figures aren't on the map.
// Chequamegon's landmarks are dense enough (6+ within a few hundred
// metres in the northern loop) that even staggered/resized labels still
// read as cluttered showing the whole course at once — Robin, 2026-09-08:
// "only show the markers +/- say 5km from the white triangle track
// position, we can adjust if its too close/far". Scoped to
// WIDE_LANDMARK_SLUGS only; other climbs' landmark lists are sparse
// enough (2-8, spread over the whole route) that seeing them all at once
// is the more useful default, not a clutter problem to solve.
const LANDMARK_VISIBLE_RANGE_M = 5000;

function RouteMarkers({
  rd,
  slug,
  state,
  mapStyle,
  endLabel,
  travelM,
}: {
  rd: RouteData;
  slug: string;
  state: SceneState;
  mapStyle: MapStyle;
  endLabel: string;
  travelM: number;
}) {
  const markers: WedgeMarker[] = useMemo(() => {
    // Tier assigned by each landmark's position in the FULL list, before
    // the visibility filter below — not a running counter over whichever
    // subset is currently visible. Robin, 2026-09-08: "some markers were
    // appearing then disappearing and coming back at different heights" —
    // that was a running counter reassigning tiers every time the visible
    // set changed as the travel position moved, so the same landmark could
    // land on a different height tier each time it re-entered range. A
    // landmark's tier (and therefore its height) is now fixed regardless of
    // which other landmarks are visible alongside it.
    const allTowns = (LANDMARKS[slug] ?? []).map((t, i) => ({ ...t, tier: i % TOWN_TIER_HEIGHTS.length }));
    const towns = WIDE_LANDMARK_SLUGS.has(slug)
      ? allTowns.filter((t) => Math.abs(t.distanceM - travelM) <= LANDMARK_VISIBLE_RANGE_M)
      : allTowns;
    const ms: WedgeMarker[] = towns.map((t) => ({ distanceM: t.distanceM, label: t.label, kind: 'town' as const, tier: t.tier }));
    for (let km = 5; km < rd.lengthM / 1000; km += 5) {
      ms.push({ distanceM: km * 1000, label: `${km}km · ${Math.round(elevationAtDistance(rd, km * 1000))}m`, kind: 'km' });
    }
    const endElev = rd.route[rd.route.length - 1].elevationM;
    ms.push({ distanceM: rd.lengthM, label: `${(rd.lengthM / 1000).toFixed(1)}km · ${Math.round(endElev)}m · ${endLabel}`, kind: 'km' });
    return ms;
  }, [rd, slug, endLabel, travelM]);

  // Same footprintScale as the route/terrain/basemap data — tick height,
  // label offset and font size are fixed world-space sizes, so with the
  // wider footprint the camera pulls back further to frame the bigger scene
  // and these would otherwise read as too small at that distance. Scaling
  // them by the same factor keeps them legible.

  const townBoost = WIDE_LANDMARK_SLUGS.has(slug) ? WIDE_LANDMARK_BOOST : 1;

  // 2026-09-08: the first pass at fixing "markers invisible" (bigger flat
  // boost, same tick height for every town marker) overshot — Robin: "a
  // scramble of letters... very zingy... all words are around the same
  // height... too cluttered". Chequamegon's northern loop has 6+ named
  // landmarks within a few hundred metres of each other, so same-height
  // billboards stack directly on top of one another regardless of size.
  // Cycling town ticks through 3 height tiers (in route order, so two
  // landmarks close together in world space are very likely on different
  // tiers) is universal — it can only help on any climb with close-together
  // landmarks, RPI's repeated Wildhorse/Copper Basin included, never hurts
  // a climb with well-spaced ones. The colour softening is scoped to just
  // the wide-landmark slugs though, since that's specifically about toning
  // down the boosted size's contrast against Chequamegon's OpenTopoMap
  // green, not a judgement on the original red against other climbs' own
  // (mostly IGN, more muted) basemaps.
  const isWide = WIDE_LANDMARK_SLUGS.has(slug);
  const townLineColor = isWide ? '#c62828' : '#ee1c28';
  const townTextColor = isWide ? '#ff6b5f' : '#ee1c28';

  return (
    <>
      {markers.map((m, i) => {
        const { x, y, z } = positionAtDistance(rd, m.distanceM, state, mapStyle);
        const isTown = m.kind === 'town';
        const boost = isTown ? townBoost : 1;
        const tierBase = isTown ? TOWN_TIER_HEIGHTS[(m.tier ?? 0) % TOWN_TIER_HEIGHTS.length] : 500;
        const tickTop = y + tierBase * rd.footprintScale * boost;
        return (
          <group key={i}>
            <Line points={[[x, y, z], [x, tickTop, z]]} color={isTown ? townLineColor : '#999'} lineWidth={isTown ? 3 : 1.5} />
            <Billboard position={[x, tickTop + 150 * rd.footprintScale * boost, z]}>
              <Text
                fontSize={(isTown ? 220 : 170) * rd.footprintScale * boost}
                color={isTown ? townTextColor : '#fff'}
                anchorX="center"
                anchorY="bottom"
                outlineWidth={3}
                outlineColor="#000"
              >
                {m.label}
              </Text>
            </Billboard>
          </group>
        );
      })}
    </>
  );
}

interface ControlsHandle {
  resetView: () => void;
  flyTo: (distanceM: number) => void;
  flyToSmooth: (distanceM: number, dt: number) => void;
}

// Rotates the HTML compass badge (rendered outside the Canvas, off the map
// itself) to track camera yaw every frame — a plain DOM ref write, not React
// state, same reasoning as the bobbing marker: this changes every frame
// during an orbit-drag and would be wasteful to push through re-renders.
// Axis convention (from scripts/build-climb-routes.ts's project()): +X is
// east, -Z is north — so a camera-forward vector's heading is
// atan2(dirX, -dirZ), 0° = looking north, 90° = looking east. Rotating the
// rose by the *negative* of that keeps its "N" pointing at true north on
// screen as the camera orbits.
function CompassUpdater({ compassRef }: { compassRef: React.RefObject<HTMLDivElement> }) {
  const { camera } = useThree();
  const dir = useMemo(() => new THREE.Vector3(), []);
  useFrame(() => {
    if (!compassRef.current) return;
    camera.getWorldDirection(dir);
    const headingDeg = Math.atan2(dir.x, -dir.z) * (180 / Math.PI);
    compassRef.current.style.transform = `rotate(${-headingDeg}deg)`;
  });
  return null;
}

// Real terrain-mesh extent (not just the route's own bounding box) — the
// terrain is both wider (basemap padding) and taller (its DEM elevation
// range runs beyond the route's own min/max) than the route alone, so
// framing off route bounds under-frames it.
function terrainAwareBounds(rd: RouteData, base: ReturnType<typeof stateBounds>, terrain: TerrainData | null): ReturnType<typeof stateBounds> {
  if (!terrain) return base;
  let yMin = Infinity, yMax = -Infinity;
  for (const row of terrain.elevations) for (const e of row) {
    yMin = Math.min(yMin, e * rd.exaggeration);
    yMax = Math.max(yMax, e * rd.exaggeration);
  }
  const { xMin, xMax, zMin, zMax } = terrain.bounds;
  return {
    cx: (xMin + xMax) / 2,
    cy: (yMin + yMax) / 2,
    cz: (zMin + zMax) / 2,
    diag: Math.hypot(xMax - xMin, yMax - yMin, zMax - zMin),
    yMin,
    yMax,
  };
}

// The 14 2027 Tour de France UK climbs open their 3D View a bit further
// back than the standard framing — Robin, 2026-09-16: "about 3 clicks on
// the mouse wheel" zoomed out from the default. OrbitControls' default
// zoomSpeed (1) dollies by a factor of 1/0.95 (~1.053x) per wheel notch, so
// 3 notches out is ~1.053^3 ≈ 1.17x the normal initial distance.
const TDF27_UK_CLIMB_SLUGS = new Set<string>([
  'cote-de-bannau-brycheiniog',
  'cote-de-belmont',
  'cote-de-caerffili',
  'cote-de-epynt',
  'cote-de-gelligaer',
  'cote-de-hengoed',
  'cote-de-jubilee-tower',
  'cote-de-maerdy',
  'cote-de-melrose',
  'cote-de-parbold',
  'cote-de-penrhys',
  'cote-de-rhigos',
  'cote-de-trough-of-bowland',
  'cote-de-waddington-fell',
]);
const TDF27_UK_INITIAL_ZOOM_OUT = 1.17;

// Per-climb rotation (degrees, about the vertical axis) of the default 3/4 starting view, for climbs where the
// default angle looks along the route or hides the summit behind a ridge. Also what "Reset view" returns to.
// Positive turns the camera anticlockwise seen from above.
const INITIAL_VIEW_YAW_DEG: Record<string, number> = {
  'passo-daone': 90,
  'forca-ventolosa': 90,
  'madonna-del-ghisallo': -90,
  // Camera behind the start (Sulmona), looking along the route toward the finish: start->finish heading in scene
  // coordinates is (+10.4 km east, +5.0 km south), so the camera sits west-north-west of the start.
  'sulmona-campo-di-giove': -160,
};
// Per-climb extra pull-back of the starting view (1 = default), where the start sits too close to the frame edge.
const INITIAL_VIEW_ZOOM_OUT: Record<string, number> = {
  'sulmona-campo-di-giove': 1.2,
};

// Lowest the 3D View camera may sit above the ground, in scene units.
const TERRAIN_CLEARANCE = 200;

const SceneControls = forwardRef<ControlsHandle, { rd: RouteData; slug: string; state: SceneState; mapStyle: MapStyle; viewRef?: React.MutableRefObject<ViewPose | null>; viewActive: boolean; travelM: number }>(
  function SceneControls({ rd, slug, state, mapStyle, viewRef, viewActive, travelM }, ref) {
    const { camera } = useThree();
    const controlsRef = useRef<any>(null);
    const meta = useBasemapMeta(slug, rd.footprintScale);
    const terrain = useTerrainData(slug, rd.footprintScale, meta ? meta.terrainVersion ?? '' : null);
    const isTerrain = state === 'B' && mapStyle === 'terrain';
    const bounds = useMemo(() => {
      const base = stateBounds(rd, state, mapStyle);
      return isTerrain ? terrainAwareBounds(rd, base, terrain) : base;
    }, [rd, state, mapStyle, isTerrain, terrain]);

    // Wedge (state 'C') camera distance — Robin: "side on projection, no
    // zoom no rotation... fully framed... does not show whole of climb"
    // (col-d'Ornon, 2026-08-27 — an earlier pass here only fit the height
    // and let flyTo pan sideways to reveal the rest of the length, which
    // read as "not the whole climb"; fixed by fitting BOTH dimensions so
    // the entire wedge is visible at once, permanently). Distance is
    // whichever of (fit the full rise vertically) / (fit the full length
    // horizontally, via the live camera aspect) needs the camera further
    // back — never both are just barely fit, so nothing crops on either
    // axis regardless of a climb's own length:height ratio.
    const WEDGE_FOV_DEG = 45; // must match the Canvas `camera={{ fov: 45 }}` prop below
    // Fixed world-space margins, not a percentage — WedgeAltitudeLines'
    // start/summit labels (both parked at labelX=-600, extending further
    // left via anchorX="right") and RouteMarkers' summit km-marker text
    // (centred on the route's own end point, so half its width overhangs
    // to the right) are a roughly CONSTANT size regardless of the climb's
    // own length, so a percentage-of-length padding badly under-covers
    // short climbs and over-covers long ones. Found by Robin on col-dornon
    // (2026-08-27): the previous 1.3x-of-length padding fit the wedge
    // shape itself but clipped both text labels at the frame edges.
    const WEDGE_MARGIN_X = 2800; // covers the wider of the two label overhangs (right, ~2270; left, ~2000), plus buffer
    const WEDGE_MARGIN_Y = 1800; // covers the summit km-marker's tick+label rising above the ribbon top
    const wedgeCamZ = useMemo(() => {
      if (state !== 'C') return 0;
      const vFovRad = (WEDGE_FOV_DEG * Math.PI) / 180;
      const distForHeight = ((bounds.yMax - bounds.yMin) / 2 + WEDGE_MARGIN_Y) / Math.tan(vFovRad / 2);
      const aspect = camera instanceof THREE.PerspectiveCamera ? camera.aspect : 16 / 9;
      const distForWidth = (rd.lengthM / 2 + WEDGE_MARGIN_X) / (aspect * Math.tan(vFovRad / 2));
      return Math.max(distForHeight, distForWidth);
    }, [state, bounds, rd, camera]);

    // The user's actual desired camera-to-target offset (angle + distance) —
    // updated only by genuine user interaction (handleControlsChange, wired
    // to OrbitControls' own onChange) or a fresh resetView. Deliberately NOT
    // updated by flyTo's terrain-safety clamp below: that clamp corrects
    // *this render's* position only. Writing the clamped result back in here
    // would let it compound — terrain rises overall along this climb, so
    // each clamp nudge would ratchet the effective distance down a little
    // more on every subsequent slider move, reading as progressive zoom-in.
    const desiredOffsetRef = useRef<THREE.Vector3 | null>(null);
    // On terrain, the camera's height is governed by this — its vertical
    // clearance above the actual DEM surface directly beneath it — not by
    // desiredOffsetRef's y-component. Terrain rises and falls a lot along
    // this climb; holding a fixed clearance means the camera rises and falls
    // with the ground (what was asked for), rather than either holding a
    // fixed absolute offset (which could bury it underground on a rise) or
    // the old hard 300-unit clamp (which discarded whatever height the user
    // had actually set).
    const desiredClearanceRef = useRef<number | null>(null);
    // Only meaningful when wedgeZoomEnabled (routes over
    // WEDGE_ZOOM_LENGTH_THRESHOLD_M) — the rider's last chosen wedge camera
    // distance (captured off real scroll/pinch input by handleControlsChange
    // below), preserved across travel-slider moves/autoplay so flyTo/
    // flyToSmooth don't snap back to the full-frame wedgeCamZ on every
    // tick. Unused (and enableZoom is false) for every shorter climb, which
    // keeps its exact original "no zoom no rotation" fixed frame.
    const wedgeDistRef = useRef<number | null>(null);
    const wedgeZoomEnabled = state === 'C' && rd.lengthM > WEDGE_ZOOM_LENGTH_THRESHOLD_M;

    // The camera distance that frames just a WEDGE_ZOOM_WINDOW_M-wide slice
    // of the climb centred on `centerM`, rather than wedgeCamZ's whole-route
    // frame — this is what makes zooming in actually reveal more gradient
    // detail instead of just re-fitting the same whole-climb shape closer.
    // Vertical bound comes from the real elevation range WITHIN that window
    // (not the climb's full rise) so a flat stretch zooms in tight and a
    // steep one doesn't.
    const wedgeCloseCamZFor = (centerM: number) => {
      const vFovRad = (WEDGE_FOV_DEG * Math.PI) / 180;
      const halfWindow = WEDGE_ZOOM_WINDOW_M / 2;
      const d0 = Math.max(0, centerM - halfWindow);
      const d1 = Math.min(rd.lengthM, centerM + halfWindow);
      const startElev = rd.route[0].elevationM;
      let yMin = Infinity, yMax = -Infinity;
      for (const pt of rd.route) {
        if (pt.distanceM < d0 || pt.distanceM > d1) continue;
        const y = (pt.elevationM - startElev) * rd.exaggeration;
        if (y < yMin) yMin = y;
        if (y > yMax) yMax = y;
      }
      if (yMin === Infinity) { yMin = 0; yMax = 0; }
      const distForHeight = ((yMax - yMin) / 2 + WEDGE_ZOOM_MARGIN_Y) / Math.tan(vFovRad / 2);
      const aspect = camera instanceof THREE.PerspectiveCamera ? camera.aspect : 16 / 9;
      const distForWidth = (halfWindow + WEDGE_ZOOM_MARGIN_X) / (aspect * Math.tan(vFovRad / 2));
      return Math.max(distForHeight, distForWidth);
    };

    // OrbitControls' onChange fires on ANY change .update() produces —
    // including our own programmatic repositioning below, not just real user
    // drags/scrolls. Without this guard, flyTo's own position would get
    // captured straight back into these refs by its own update() call,
    // silently reintroducing the compounding-zoom bug.
    const isProgrammaticRef = useRef(false);

    const handleControlsChange = () => {
      if (isProgrammaticRef.current) return;
      if (state === 'C') {
        // Wedge never rotates or pans (enableRotate/enablePan are always
        // false) — the only genuine user input that can land here is a
        // zoom-enabled long route's scroll/pinch dolly, which only changes
        // distance. desiredOffsetRef/desiredClearanceRef below are Plan/
        // Route-only concerns and don't apply to the wedge's pure side view.
        if (wedgeZoomEnabled && controlsRef.current) {
          wedgeDistRef.current = camera.position.z - controlsRef.current.target.z;
        }
        return;
      }
      if (controlsRef.current) {
        desiredOffsetRef.current = new THREE.Vector3().subVectors(camera.position, controlsRef.current.target);
        if (isTerrain && terrain) {
          const camTerrainY = terrainElevationAt(terrain, camera.position.x, camera.position.z) * rd.exaggeration;
          desiredClearanceRef.current = camera.position.y - camTerrainY;
        }
      }
    };

    const resetView = () => {
      if (state === 'C') {
        // Pure side-on elevation — zero tilt, centred on and fully framing
        // the whole climb (see wedgeCamZ above). computeFlyTarget below
        // returns this exact same position for every travel distance, so
        // this is also the permanent view, not just an initial one.
        const camPos = new THREE.Vector3(bounds.cx, bounds.cy, wedgeCamZ);
        desiredOffsetRef.current = new THREE.Vector3(0, 0, wedgeCamZ);
        wedgeDistRef.current = wedgeCamZ;
        isProgrammaticRef.current = true;
        camera.position.copy(camPos);
        if (controlsRef.current) {
          controlsRef.current.target.set(bounds.cx, bounds.cy, 0);
          controlsRef.current.update();
        }
        isProgrammaticRef.current = false;
        return;
      }
      // A generic elevated 3/4 view — frames Plan/Route's quite different
      // shapes (spread-out plan, raised route) reasonably well without
      // needing a bespoke angle per state.
      const zoomOut = (TDF27_UK_CLIMB_SLUGS.has(slug) ? TDF27_UK_INITIAL_ZOOM_OUT : 1) * (INITIAL_VIEW_ZOOM_OUT[slug] ?? 1);
      const offset = new THREE.Vector3(0.6, 0.5, 0.6).normalize().multiplyScalar(bounds.diag * 0.8 * zoomOut);
      const yawDeg = INITIAL_VIEW_YAW_DEG[slug];
      if (yawDeg) offset.applyAxisAngle(new THREE.Vector3(0, 1, 0), (yawDeg * Math.PI) / 180);
      desiredOffsetRef.current = offset.clone();
      const camPos = new THREE.Vector3(bounds.cx + offset.x, bounds.cy + offset.y, bounds.cz + offset.z);
      if (isTerrain && terrain) {
        const camTerrainY = terrainElevationAt(terrain, camPos.x, camPos.z) * rd.exaggeration;
        desiredClearanceRef.current = camPos.y - camTerrainY;
      }
      isProgrammaticRef.current = true;
      camera.position.copy(camPos);
      if (controlsRef.current) {
        controlsRef.current.target.set(bounds.cx, bounds.cy, bounds.cz);
        controlsRef.current.update();
      }
      isProgrammaticRef.current = false;
    };

    // Shared math for flyTo/flyToSmooth below — where the camera and its
    // look-at target *should* be for a given travel distance. Doesn't move
    // anything itself; callers decide whether to snap there instantly or
    // ease toward it.
    const computeFlyTarget = (distanceM: number) => {
      const p = positionAtDistance(rd, distanceM, state, mapStyle);

      if (state === 'C') {
        if (!wedgeZoomEnabled) {
          // Wedge is fully framed on both axes (see wedgeCamZ above) — the
          // whole climb is always visible, so the camera has nothing to
          // track and never moves; only WedgeTravelMarker's cone slides
          // sideways within this fixed frame as travel changes.
          return {
            camPos: new THREE.Vector3(bounds.cx, bounds.cy, wedgeCamZ),
            targetPos: new THREE.Vector3(bounds.cx, bounds.cy, 0),
          };
        }
        // Zoomed-in wedge (30km+ events only): keep whatever distance the
        // rider last scrolled to (wedgeDistRef) instead of snapping back to
        // the full-frame wedgeCamZ on every slider move/autoplay tick, and
        // pan the camera+target toward the white travel marker's own
        // position (`p`, computed above) in step with how zoomed in they
        // are — t=0 at the full-frame distance (matches the un-zoomed case
        // exactly, camera centred on the whole climb), t=1 at
        // wedgeCloseCamZFor's close distance (camera centred ON the
        // marker). Still a pure side-on Z-offset from that centre — no
        // rotation, matching "just side view in and out."
        const dist = wedgeDistRef.current ?? wedgeCamZ;
        const closeDist = wedgeCloseCamZFor(distanceM);
        const span = Math.max(1, wedgeCamZ - closeDist);
        const t = Math.min(1, Math.max(0, (wedgeCamZ - dist) / span));
        const cx = bounds.cx + (p.x - bounds.cx) * t;
        const cy = bounds.cy + (p.y - bounds.cy) * t;
        return {
          camPos: new THREE.Vector3(cx, cy, dist),
          targetPos: new THREE.Vector3(cx, cy, 0),
        };
      }

      let offset = desiredOffsetRef.current;
      if (!offset || offset.lengthSq() < 1) {
        // Degenerate only if flyTo is somehow called before any view has
        // ever been set — fall back to a sensible preset per state. Plan
        // goes straight overhead, further back, since an oblique close-up
        // just magnifies the basemap texture past its native resolution and
        // reads as blurry; flat-map Route needs more room than terrain,
        // since the ribbon towers up as a tall thin wall over a flat plane
        // with nothing around it to give it scale.
        const dir = state === 'A' ? new THREE.Vector3(0, 1, 0.0001).normalize() : new THREE.Vector3(0.5, 0.4, 0.8).normalize();
        const flyDist = state === 'A' ? bounds.diag * 0.16 : bounds.diag * (isTerrain ? 0.14 : 0.22);
        offset = dir.multiplyScalar(flyDist);
        desiredOffsetRef.current = offset.clone();
      }

      const camX = p.x + offset.x;
      const camZ = p.z + offset.z;
      let camY = p.y + offset.y;
      let targetY = p.y;

      if (isTerrain && terrain) {
        const targetTerrainY = terrainElevationAt(terrain, p.x, p.z) * rd.exaggeration;
        targetY = Math.max(targetY, targetTerrainY + 20);
        const camTerrainY = terrainElevationAt(terrain, camX, camZ) * rd.exaggeration;
        const clearance = desiredClearanceRef.current ?? 300;
        camY = camTerrainY + clearance;
      }

      return {
        camPos: new THREE.Vector3(camX, camY, camZ),
        targetPos: new THREE.Vector3(p.x, targetY, p.z),
      };
    };

    // Travel along the route to a specific distance — a close-up view
    // (much nearer than resetView's whole-route framing), so this is the
    // control for actually moving along the climb rather than just orbiting
    // around a fixed point. Snaps instantly; used for direct manipulation
    // (the travel slider) where immediate response is what's wanted.
    const flyTo = (distanceM: number) => {
      const { camPos, targetPos } = computeFlyTarget(distanceM);
      isProgrammaticRef.current = true;
      camera.position.copy(camPos);
      if (controlsRef.current) {
        controlsRef.current.target.copy(targetPos);
        controlsRef.current.update();
      }
      isProgrammaticRef.current = false;
    };

    // Same as flyTo but eases toward the target over FLY_SMOOTH_TAU_MS
    // instead of snapping — see FLY_SMOOTH_TAU_MS for why. `dt` is the real
    // elapsed ms since the last call (the autoplay loop already tracks this
    // for its distance step), so the ease rate stays frame-rate independent.
    const flyToSmooth = (distanceM: number, dt: number) => {
      const { camPos, targetPos } = computeFlyTarget(distanceM);
      const alpha = 1 - Math.exp(-dt / FLY_SMOOTH_TAU_MS);
      isProgrammaticRef.current = true;
      camera.position.lerp(camPos, alpha);
      if (controlsRef.current) {
        controlsRef.current.target.lerp(targetPos, alpha);
        controlsRef.current.update();
      }
      isProgrammaticRef.current = false;
    };

    useImperativeHandle(ref, () => ({ resetView, flyTo, flyToSmooth }));

    // Keep the camera above the terrain however it got there (drag, wheel zoom or travel): the
    // mesh is a single surface, so from underneath it shows its inside.
    useFrame(() => {
      const controls = controlsRef.current;
      if (!isTerrain || !terrain || !controls) return;
      const floor = terrainElevationAt(terrain, camera.position.x, camera.position.z) * rd.exaggeration + TERRAIN_CLEARANCE;
      if (camera.position.y >= floor) return;
      camera.position.y = floor;
      desiredClearanceRef.current = Math.max(desiredClearanceRef.current ?? 0, TERRAIN_CLEARANCE);
      isProgrammaticRef.current = true;
      controls.update();
      isProgrammaticRef.current = false;
    });

    // Share the 3D View camera with Photo view: publish it while on screen, take it back on return.
    const takeView = useRef(false);
    useEffect(() => {
      if (!viewActive || !isTerrain) takeView.current = true;
    }, [viewActive, isTerrain]);
    useFrame(() => {
      const controls = controlsRef.current;
      if (!viewRef || !viewActive || !isTerrain || !terrain || !controls) return;
      const scale = rd.footprintScale;
      const pose = viewRef.current;
      if (takeView.current && pose) {
        takeView.current = false;
        const x = pose.east * scale;
        const z = -pose.north * scale;
        const target = new THREE.Vector3(x, terrainElevationAt(terrain, x, z) * rd.exaggeration, z);
        const flat = pose.dist * scale * Math.sin(pose.phi);
        const offset = new THREE.Vector3(flat * Math.sin(pose.bearing), pose.dist * scale * Math.cos(pose.phi), -flat * Math.cos(pose.bearing));
        desiredOffsetRef.current = offset.clone();
        isProgrammaticRef.current = true;
        camera.position.copy(target).add(offset);
        camera.position.y = Math.max(camera.position.y, terrainElevationAt(terrain, camera.position.x, camera.position.z) * rd.exaggeration + 100);
        desiredClearanceRef.current = camera.position.y - terrainElevationAt(terrain, camera.position.x, camera.position.z) * rd.exaggeration;
        controls.target.copy(target);
        controls.update();
        isProgrammaticRef.current = false;
        if (Math.abs(pose.travelM - travelM) > 1) flyTo(travelM);
        return;
      }
      takeView.current = false;
      const o = camera.position.clone().sub(controls.target);
      viewRef.current = {
        east: controls.target.x / scale,
        north: -controls.target.z / scale,
        bearing: Math.atan2(o.x, -o.z),
        phi: Math.acos(THREE.MathUtils.clamp(o.y / o.length(), -1, 1)),
        dist: o.length() / scale,
        travelM,
      };
    });
    useEffect(resetView, [state, isTerrain, terrain]); // eslint-disable-line react-hooks/exhaustive-deps

    return (
      <OrbitControls
        ref={controlsRef}
        enablePan={false}
        // Wedge: "side on projection, no zoom no rotation... just side view
        // in and out" — rotation is always off here, full stop. Zoom is
        // also off by default (fully framed and permanently fixed, see
        // wedgeCamZ above) except on 30km+ events (wedgeZoomEnabled), which
        // get scroll/pinch zoom bounded between the full-frame distance and
        // wedgeCloseCamZFor's close-in distance — see computeFlyTarget.
        enableRotate={state !== 'C'}
        enableZoom={state !== 'C' || wedgeZoomEnabled}
        enableDamping
        dampingFactor={0.08}
        minPolarAngle={0.02}
        maxPolarAngle={isTerrain ? 1.25 : 1.5}
        minDistance={wedgeZoomEnabled ? wedgeCloseCamZFor(bounds.cx) : bounds.diag * 0.03}
        maxDistance={state === 'C' ? wedgeCamZ : bounds.diag * 4}
        onChange={handleControlsChange}
        makeDefault
      />
    );
  }
);

/** A camera view in real-world terms, so another viewer can reproduce it. */
export interface ViewPose {
  /** Point looked at, in metres east / north of the route start. */
  east: number;
  north: number;
  /** Compass direction (radians) from that point to the camera, its tilt from vertical, and distance in metres. */
  bearing: number;
  phi: number;
  dist: number;
  /** Route position when the view was taken. */
  travelM: number;
}

export interface TravelInfo {
  distanceM: number;
  gradientPct: number;
  elevationM: number;
}

export default function DebugScene({
  slug,
  influences,
  state,
  mapStyle,
  onTravelChange,
  syncDistanceM,
  playing,
  onPlayingChange,
  viewRef,
  viewActive = true,
  smoothing,
  onSmoothingChange,
  footprintScale = DEFAULT_FOOTPRINT_SCALE,
  playDurationS = DEFAULT_PLAY_DURATION_S,
  maxSmoothingM = DEFAULT_MAX_SMOOTHING_M,
  exaggerationMultiplier = 1,
  highlightOffsetScale = 1,
  endLabel = 'Summit',
}: {
  slug: string;
  influences: [number, number];
  state: SceneState;
  mapStyle: MapStyle;
  /** Fires on mount (once route data loads) and on every slider move — lets
   *  a parent page (e.g. a gear-achievability panel) react to where the
   *  user currently is on the climb without re-fetching route data itself. */
  onTravelChange?: (info: TravelInfo) => void;
  /** Position set by another viewer on the same page; this one moves to match. */
  syncDistanceM?: number;
  /** Play state held by the page (shared between viewers). Omit to keep it in here. */
  playing?: boolean;
  onPlayingChange?: (playing: boolean) => void;
  /** Camera view shared with another viewer, and whether this one is on screen. */
  viewRef?: React.MutableRefObject<ViewPose | null>;
  viewActive?: boolean;
  /** Smoothing slider value held by the page (shared between viewers). Omit to keep it in here. */
  smoothing?: number;
  onSmoothingChange?: (value: number) => void;
  /** Horizontal (x/z) footprint multiplier — see DEFAULT_FOOTPRINT_SCALE's
   *  comment. Defaults to the value every Grand Tour climb already renders
   *  with; only Rebecca's Private Idaho currently passes a larger override. */
  footprintScale?: number;
  /** Seconds for the Play button to traverse the WHOLE route, regardless of
   *  its actual length — see DEFAULT_PLAY_DURATION_S's comment. Defaults to
   *  the fixed 25s every Grand Tour climb already plays at. */
  playDurationS?: number;
  /** Upper bound (metres) on the Smoothing slider — see
   *  DEFAULT_MAX_SMOOTHING_M's comment. Defaults to the fixed 1000m every
   *  Grand Tour climb already has. */
  maxSmoothingM?: number;
  /** Multiplies computeExaggeration's own (already ceiling-clamped) result
   *  — a page-level relief boost for routes whose elevation RANGE is so
   *  small that even the 15x ceiling reads as flat. Defaults to 1 (a
   *  no-op) for every Grand Tour climb and RPI route. */
  exaggerationMultiplier?: number;
  /** Multiplies RouteHighlight's own computed line-clearance margin — see
   *  its own comment. Defaults to 1 (a no-op) for every existing page;
   *  Montréal Worlds dials it down since its footprintScale+exaggeration
   *  combination otherwise floats the line well clear of the terrain. */
  highlightOffsetScale?: number;
  /** Word used for the route's final marker/altitude-line label (RouteMarkers'
   *  last km tick, WedgeAltitudeLines' end-of-ribbon label) — "Summit" reads
   *  wrong for a point-to-point/loop race that doesn't crest a mountain.
   *  Robin, 2026-09-05, re Chequamegon: "at the end of the 67km route the
   *  marker says summit. not really. it is the finish of the ride." Defaults
   *  to "Summit" for every Grand Tour climb (a real mountain-pass summit);
   *  Chequamegon and Rebecca's Private Idaho (both races with a finish line,
   *  not a climb) pass "Finish". */
  endLabel?: string;
}) {
  const controlsRef = useRef<ControlsHandle>(null);
  const compassRef = useRef<HTMLDivElement>(null);
  const [travelKm, setTravelKm] = useState(0);
  // The slider thumb itself drags at fine (1m) granularity for a smooth
  // feel, but the value actually fed into the gradient-smoothing recompute
  // (and shown in the label) snaps to the nearest 50m — Robin: "make the
  // slider move smoothly but only change the smoothing amount in 50m
  // increments." Keeps native drag motion fluid while avoiding a re-smooth
  // recompute on every pixel of movement.
  const [ownSmoothing, setOwnSmoothing] = useState(0);
  const smoothWindowMRaw = smoothing ?? ownSmoothing;
  const setSmoothWindowMRaw = onSmoothingChange ?? setOwnSmoothing;
  const SMOOTH_STEP_M = 50;
  const smoothWindowM = Math.round(smoothWindowMRaw / SMOOTH_STEP_M) * SMOOTH_STEP_M;
  const [ownPlaying, setOwnPlaying] = useState(false);
  const isPlaying = playing ?? ownPlaying;
  const setIsPlaying = onPlayingChange ?? setOwnPlaying;
  const rd = useRouteData(slug, footprintScale, exaggerationMultiplier);

  useEffect(() => {
    setTravelKm(0);
    setIsPlaying(false);
  }, [slug]);

  // Play/pause: animates travelKm from wherever it currently sits up to the
  // route's end, whole climb in playDurationS regardless of route length,
  // via requestAnimationFrame (not setInterval) so speed doesn't drift with
  // frame rate — each tick advances by real elapsed time, not a fixed step.
  useEffect(() => {
    if (!isPlaying || !rd) return;
    const ratePerMs = rd.lengthM / (playDurationS * 1000);
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = now - last;
      last = now;
      setTravelKm((prev) => {
        const next = Math.min(rd.lengthM, prev + dt * ratePerMs);
        controlsRef.current?.flyToSmooth(next, dt);
        return next;
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying, rd, playDurationS]);

  useEffect(() => {
    if (rd && isPlaying && travelKm >= rd.lengthM) setIsPlaying(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rd, isPlaying, travelKm]);

  useEffect(() => {
    if (!rd || syncDistanceM === undefined || syncDistanceM === travelKm) return;
    setIsPlaying(false);
    setTravelKm(syncDistanceM);
    controlsRef.current?.flyTo(syncDistanceM);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rd, syncDistanceM]);

  useEffect(() => {
    if (!rd || !onTravelChange) return;
    onTravelChange({ distanceM: travelKm, gradientPct: smoothedGradientAt(rd, travelKm, FOLLOW_SMOOTH_M), elevationM: elevationAtDistance(rd, travelKm) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rd, travelKm]);

  if (!rd) {
    return (
      <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#888', fontFamily: 'sans-serif' }}>
        Loading {slug}…
      </div>
    );
  }

  // Smoothing affects the Wedge ribbon and RouteHighlight's gradient-coloured
  // line on Plan/Route (3D terrain) — no point showing the control anywhere
  // else, where it has no effect. Route (flat map) no longer exists as a
  // reachable state (see the note in RouteHighlight above).
  const ribbonVisible = state === 'C';
  const smoothingSliderVisible = ribbonVisible || state === 'A' || (state === 'B' && mapStyle === 'terrain');

  return (
    <div style={{ width: '100%', height: '100%', position: 'relative' }}>
      <div className="map-top-right" style={{ position: 'absolute', top: 10, right: 10, zIndex: 10, display: 'flex', gap: 8 }}>
        {/* Strava link before Download GPX (Robin, 2026-09-18, re Montréal's
            Camillien-Houde link — applies to every climb with a Strava
            segment, not just this one, since both buttons share this one
            control row). */}
        {CLIMB_STRAVA_SEGMENTS[slug] && (() => {
          const seg = CLIMB_STRAVA_SEGMENTS[slug];
          const label = seg.name ? `${seg.name}, ${seg.lengthKm}km` : `${seg.lengthKm}km segment`;
          return (
            <a
              className="map-gpx-btn"
              href={`https://www.strava.com/segments/${seg.id}`}
              target="_blank"
              rel="noopener"
              title={`${label} — ${seg.fit}`}
            >
              View segment on Strava ↗
            </a>
          );
        })()}
        {!GPX_UNAVAILABLE_CLIMB_SLUGS.has(slug) && !GPX_2026_GRAND_TOUR_SLUGS.has(slug) && !(GPX_2027_GRAND_TOUR_SLUGS.has(slug) && CLIMB_STRAVA_SEGMENTS[slug]) && (
          <a
            className="map-gpx-btn"
            href={`/climbs/routes/${slug}.gpx`}
            download
            onClick={() => trackGpxDownload(slug)}
            title={GPX_PARTIAL_CLIMB_SLUGS.has(slug) ? GPX_PARTIAL_CLIMB_CAVEAT : undefined}
          >
            Download GPX
          </a>
        )}
        <button
          onClick={() => controlsRef.current?.resetView()}
          style={{ padding: '8px 16px', background: '#555', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer' }}
        >
          Reset view
        </button>
      </div>
      <div className="map-overlay-compass">
        <div ref={compassRef} style={{ position: 'relative', width: '100%', height: '100%' }}>
          <span style={{ position: 'absolute', top: 3, left: '50%', transform: 'translateX(-50%)', color: '#ee1c28', fontWeight: 700, fontSize: 13, fontFamily: 'sans-serif' }}>N</span>
          <span style={{ position: 'absolute', bottom: 3, left: '50%', transform: 'translateX(-50%)', color: '#ccc', fontSize: 11, fontFamily: 'sans-serif' }}>S</span>
          <span style={{ position: 'absolute', left: 4, top: '50%', transform: 'translateY(-50%)', color: '#ccc', fontSize: 11, fontFamily: 'sans-serif' }}>W</span>
          <span style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)', color: '#ccc', fontSize: 11, fontFamily: 'sans-serif' }}>E</span>
          <div style={{ position: 'absolute', left: '50%', top: '50%', width: 2, height: 22, background: '#ee1c28', transform: 'translate(-50%, -100%)', transformOrigin: 'bottom' }} />
        </div>
      </div>
      <div className="map-overlay-stack">
        <div className="map-overlay">
          <span>Travel along route</span>
          <input
            type="range"
            min={0}
            max={rd.lengthM}
            step={50}
            value={travelKm}
            onChange={(e) => {
              const d = Number(e.target.value);
              setIsPlaying(false);
              setTravelKm(d);
              controlsRef.current?.flyTo(d);
            }}
            className="map-overlay-slider"
          />
          <span style={{ minWidth: 60, textAlign: 'right' }}>{(travelKm / 1000).toFixed(1)}km</span>
          <button
            onClick={() => setIsPlaying(!isPlaying)}
            style={{
              padding: '4px 12px', background: isPlaying ? '#555' : '#12b05f', color: '#fff', border: 'none',
              borderRadius: 6, cursor: 'pointer', fontFamily: 'sans-serif', fontSize: 13, fontWeight: 600, flexShrink: 0,
            }}
          >
            {isPlaying ? 'Pause' : 'Play'}
          </button>
        </div>
        {smoothingSliderVisible && (
          <div className="map-overlay">
            <span>Smoothing</span>
            <input
              type="range"
              min={0}
              max={maxSmoothingM}
              step={1}
              value={smoothWindowMRaw}
              onChange={(e) => setSmoothWindowMRaw(Number(e.target.value))}
              className="map-overlay-slider"
            />
            <span style={{ minWidth: 46, textAlign: 'right' }}>{smoothWindowM === 0 ? 'off' : `${smoothWindowM}m`}</span>
          </div>
        )}
      </div>
      <Canvas
        key={slug}
        // Not drawn while another viewer covers it: a second live 3D scene is costly on a phone.
        frameloop={viewActive ? 'always' : 'never'}
        // far was a fixed 500,000 — comfortably beyond anything a Grand Tour
        // climb's ~30,000-unit scene needs, but on Rebecca's Private Idaho's
        // wider footprintScale (6x) the basemap plane's padded far corner can
        // sit well past that, since PAD_PCT's extra 35% margin (real for the
        // map, not present on the route line itself) pushes it further from
        // camera than the route ever reaches — WebGL silently clips anything
        // beyond `far`, which is exactly why the map appeared to stop partway
        // while the route line (no such padding) kept rendering in full.
        // Bumped with generous headroom rather than computed exactly, so a
        // future even-longer route doesn't reopen the same failure mode.
        camera={{ fov: 45, near: 1, far: 5000000 }}
        gl={{ antialias: true, preserveDrawingBuffer: true, logarithmicDepthBuffer: true }}
      >
        <color attach="background" args={['#1a1a1a']} />
        <ambientLight intensity={0.75} />
        <directionalLight position={[-4000, 8000, 5000]} intensity={0.6} />
        <RibbonMesh rd={rd} influences={influences} smoothWindowM={smoothWindowM} visible={ribbonVisible} />
        <BasemapPlane slug={slug} visible={state === 'A' || (state === 'B' && mapStyle === 'flat')} footprintScale={footprintScale} />
        <TerrainMesh slug={slug} rd={rd} visible={state === 'B' && mapStyle === 'terrain'} />
        <TerrainSkirt slug={slug} rd={rd} visible={state === 'B' && mapStyle === 'terrain'} />
        <RouteHighlight rd={rd} slug={slug} state={state} mapStyle={mapStyle} smoothWindowM={smoothWindowM} highlightOffsetScale={highlightOffsetScale} />
        <TerrainTravelMarker rd={rd} slug={slug} state={state} mapStyle={mapStyle} travelM={travelKm} />
        <PlanTravelMarker rd={rd} state={state} travelM={travelKm} />
        <RouteMarkers rd={rd} slug={slug} state={state} mapStyle={mapStyle} endLabel={endLabel} travelM={travelKm} />
        <WedgeAltitudeLines rd={rd} state={state} endLabel={endLabel} />
        <WedgeTravelMarker rd={rd} state={state} travelM={travelKm} />
        <SceneControls rd={rd} slug={slug} state={state} mapStyle={mapStyle} viewRef={viewRef} viewActive={viewActive} travelM={travelKm} ref={controlsRef} />
        <CompassUpdater compassRef={compassRef} />
      </Canvas>
    </div>
  );
}
