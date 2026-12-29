'use client';

/**
 * Google Photorealistic 3D Tiles view of a climb, alongside the OpenTopoMap
 * terrain in DebugScene. Each mount is one billable "root tileset" request, capped
 * per month by worker/photo.js (see ClimbDetailClient).
 * Google's terms: keep the on-screen credit; never store or re-host the tiles.
 */
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { OrbitControls, Line, Text, Billboard } from '@react-three/drei';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { TilesRenderer } from '3d-tiles-renderer/three';
import { GoogleCloudAuthPlugin } from '3d-tiles-renderer/core/plugins';
import { GLTFExtensionsPlugin, ReorientationPlugin } from '3d-tiles-renderer/three/plugins';
import { colourForGradient } from '@/lib/climbs/gradientColour';
import { smoothGradients } from '@/lib/climbs/morphGeometry';
import type { TravelInfo, ViewPose } from './DebugScene';

interface Pt {
  lat: number;
  lon: number;
  distanceM: number;
  elevationM: number;
  gradientPct: number;
}

const LIFT_M = 0.5; // line height above the photographed surface: on the road, not floating over it
// The line is then pulled this far along the line of sight, so bumps in the mesh don't swallow it
// without shifting where it appears on screen.
const PULL_TOWARD_CAMERA_M = 25;
// A faint second copy is pulled further, so it shows through trees and small crests just in front of
// the road, but not through a whole hillside from a lower part of the climb.
const GHOST_REACH_M = 120;
const MARKER_HEIGHT_M = 60;
// This much road either side of the marker is always drawn, even behind a crest.
const UNDER_MARKER_M = 250;
const MAX_SURFACE_GAP_M = 45; // beyond this a ray has hit a tunnel roof / cliff, not the road
// Google's heights sit above the GPX ones by the geoid height: about 50m across Europe. Ground not yet
// loaded in detail can read hundreds of metres out, and must not count towards that figure.
const GEOID_M = 48;
const GEOID_SPREAD_M = 30;
// Phones get less work per frame: fewer draping rays, slower line rebuilds and coarser tiles.
const PHONE = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;
const RAYS_PER_FRAME = PHONE ? 3 : 12;
const LINE_REBUILD_MS = PHONE ? 500 : 200;
const HEIGHTS_MS = PHONE ? 1200 : 700;
const RIDGE_CHECK_MS = 120;
const PLAY_DURATION_S = 40;
// Same range and steps as the Smoothing slider in the other views.
const MAX_SMOOTHING_M = 1000;
const SMOOTH_STEP_M = 50;
const CAMERA_CLEARANCE_M = 120; // the camera never comes closer to the ground than this
const DOWN = new THREE.Vector3(0, -1, 0);
const DEG = Math.PI / 180;
const M_PER_DEG = 111320; // metres per degree of latitude

function indexAt(pts: Pt[], d: number) {
  let lo = 0;
  while (lo < pts.length - 2 && pts[lo + 1].distanceM < d) lo++;
  const p0 = pts[lo], p1 = pts[lo + 1];
  const f = p1.distanceM > p0.distanceM ? Math.min(1, Math.max(0, (d - p0.distanceM) / (p1.distanceM - p0.distanceM))) : 0;
  return { i: lo, f };
}

// Keeps a label the same size on screen however near the camera is.
function Label({ at, text }: { at: THREE.Vector3; text: string }) {
  const ref = useRef<THREE.Group>(null);
  useFrame(({ camera }) => {
    const g = ref.current;
    if (!g) return;
    g.position.set(at.x, at.y + 60, at.z);
    g.scale.setScalar(camera.position.distanceTo(g.position) * 0.022);
  });
  return (
    <group ref={ref}>
      <Billboard>
        <Text fontSize={1} color="#fff" anchorY="bottom" outlineWidth={0.08} outlineColor="#000" material-depthTest={false} renderOrder={3}>
          {text}
        </Text>
      </Billboard>
    </group>
  );
}

function World({ name, apiKey, pts, smoothWindowM, active, viewRef, playing, travelRef, followRef, resetRef, onFail, onCredit }: {
  name: string;
  apiKey: string;
  pts: Pt[];
  smoothWindowM: number;
  active: boolean;
  viewRef: React.MutableRefObject<ViewPose | null>;
  playing: boolean;
  travelRef: React.MutableRefObject<number>;
  followRef: React.MutableRefObject<boolean>;
  resetRef: React.MutableRefObject<boolean>;
  onFail: () => void;
  onCredit: (text: string) => void;
}) {
  const { camera, gl } = useThree();
  const [tiles, setTiles] = useState<TilesRenderer | null>(null);
  const [line, setLine] = useState<THREE.Vector3[] | null>(null);
  const [ghost, setGhost] = useState<THREE.Vector3[] | null>(null);
  // First and last route point of the stretch under the marker.
  const [under, setUnder] = useState<[number, number]>([0, 1]);
  const controls = useRef<any>(null);
  const marker = useRef<THREE.Mesh>(null);
  const hits = useRef<(number | null)[]>([]);
  const cursor = useRef(0);
  const framed = useRef(false);
  const wasFollowing = useRef(false);
  // While following: the view the rider asked for, and what was actually shown last frame. Terrain
  // lifts change only the latter, so the camera settles back once the ground allows.
  const desired = useRef(new THREE.Spherical());
  const applied = useRef(new THREE.Spherical());
  // Extra height to clear terrain while following. Eased, so the camera glides rather than bobbing.
  const lift = useRef({ now: 0, goal: 0, checked: 0, ground: -Infinity });
  // Take over the 3D View camera on coming on screen; after that, follow from that view.
  const takeView = useRef(true);
  const posed = useRef(false);
  useEffect(() => {
    if (!active) takeView.current = true;
  }, [active]);
  const timers = useRef({ heights: 0, line: 0, credit: 0 });
  const raycaster = useMemo(() => {
    const r = new THREE.Raycaster();
    (r as any).firstHitOnly = true;
    return r;
  }, []);

  useEffect(() => {
    const t = new TilesRenderer();
    const draco = new DRACOLoader().setDecoderPath('https://www.gstatic.com/draco/v1/decoders/');
    t.registerPlugin(new GoogleCloudAuthPlugin({ apiToken: apiKey }));
    t.registerPlugin(new GLTFExtensionsPlugin({ dracoLoader: draco }));
    t.registerPlugin(new ReorientationPlugin({ lat: pts[0].lat * DEG, lon: pts[0].lon * DEG, height: 0 }));
    // Only failing to load at all counts; one missing tile is not worth leaving the view for.
    t.addEventListener('load-error', () => { if (!t.root) onFail(); });
    if (PHONE) t.errorTarget = 32; // after the Google plugin, which sets 20
    t.setCamera(camera);
    hits.current = pts.map(() => null);
    framed.current = false;
    setTiles(t);
    return () => {
      t.dispose();
      setTiles(null);
    };
  }, [apiKey, pts, camera]); // eslint-disable-line react-hooks/exhaustive-deps

  // World position of a lat/lon at a given height above the WGS84 ellipsoid.
  const toWorld = (t: TilesRenderer, p: Pt, height: number) => {
    const v = new THREE.Vector3();
    t.ellipsoid.getCartographicToPosition(p.lat * DEG, p.lon * DEG, height, v);
    return v.applyMatrix4(t.group.matrixWorld);
  };

  // Road height above the ellipsoid for every point: the ray hit where it is
  // believable, otherwise the GPX elevation shifted by the typical difference.
  const heights = () => {
    const diffs = pts.flatMap((p, i) => (hits.current[i] == null ? [] : [hits.current[i]! - p.elevationM])).sort((a, b) => a - b);
    const near = diffs.filter((d) => Math.abs(d - GEOID_M) < GEOID_SPREAD_M);
    const offset = near.length ? near[near.length >> 1] : GEOID_M;
    const raw = pts.map((p, i) => {
      const expected = p.elevationM + offset;
      const h = hits.current[i];
      return h != null && Math.abs(h - expected) < MAX_SURFACE_GAP_M ? h : expected;
    });
    return raw.map((h) => h + LIFT_M);
  };
  const current = useRef<number[]>([]);

  useFrame((_, dt) => {
    if (!tiles) return;
    camera.updateMatrixWorld();
    tiles.setResolutionFromRenderer(camera, gl);
    tiles.update();
    if (!tiles.root) return;
    tiles.group.updateMatrixWorld();

    if (!framed.current || resetRef.current) {
      const a = toWorld(tiles, pts[0], pts[0].elevationM);
      const b = toWorld(tiles, pts[pts.length - 1], pts[pts.length - 1].elevationM);
      const mid = toWorld(tiles, pts[pts.length >> 1], pts[pts.length >> 1].elevationM + 48);
      const back = a.clone().sub(b).setY(0);
      const span = Math.max(3000, back.length());
      camera.position.copy(mid).addScaledVector(back.normalize(), span * 0.85).add(new THREE.Vector3(0, span * 0.55, 0));
      controls.current?.target.copy(mid);
      controls.current?.update();
      framed.current = true;
      resetRef.current = false;
    }

    // East and north as directions in this scene, for translating to and from compass terms.
    const here = toWorld(tiles, pts[0], 2000);
    const east = toWorld(tiles, { ...pts[0], lon: pts[0].lon + 0.001 }, 2000).sub(here).setY(0).normalize();
    const north = toWorld(tiles, { ...pts[0], lat: pts[0].lat + 0.001 }, 2000).sub(here).setY(0).normalize();
    const lonScale = M_PER_DEG * Math.cos(pts[0].lat * DEG);

    const pose = viewRef.current;
    if (active && takeView.current && pose && controls.current) {
      takeView.current = false;
      posed.current = true;
      const at = { ...pts[0], lat: pts[0].lat + pose.north / M_PER_DEG, lon: pts[0].lon + pose.east / lonScale };
      const nearest = pts.reduce((best, p) => (Math.hypot(p.lat - at.lat, p.lon - at.lon) < Math.hypot(best.lat - at.lat, best.lon - at.lon) ? p : best));
      const top = toWorld(tiles, at, 6000);
      raycaster.set(top, toWorld(tiles, at, 0).sub(top).normalize());
      const hit = raycaster.intersectObject(tiles.group, true)[0];
      const target = hit ? hit.point.clone() : toWorld(tiles, at, nearest.elevationM + 48);
      const flat = pose.dist * Math.sin(pose.phi);
      camera.position.copy(target)
        .addScaledVector(east, flat * Math.sin(pose.bearing))
        .addScaledVector(north, flat * Math.cos(pose.bearing))
        .add(new THREE.Vector3(0, pose.dist * Math.cos(pose.phi), 0));
      controls.current.target.copy(target);
      controls.current.update();
      wasFollowing.current = false;
      followRef.current = playing || Math.abs(pose.travelM - travelRef.current) > 1;
    }

    // Drape the route a few points at a time; loops forever so it sharpens as detail loads.
    for (let n = 0; n < RAYS_PER_FRAME; n++) {
      const i = cursor.current++ % pts.length;
      const from = toWorld(tiles, pts[i], 6000);
      raycaster.set(from, toWorld(tiles, pts[i], 0).sub(from).normalize());
      const hit = raycaster.intersectObject(tiles.group, true)[0];
      // A wild reading never replaces a believable one.
      if (hit && Math.abs(6000 - hit.distance - pts[i].elevationM - GEOID_M) < GEOID_SPREAD_M + MAX_SURFACE_GAP_M) hits.current[i] = 6000 - hit.distance;
    }

    const now = performance.now();
    if (now - timers.current.heights > HEIGHTS_MS) {
      timers.current.heights = now;
      current.current = heights();
    }
    if (current.current.length && now - timers.current.line > LINE_REBUILD_MS) {
      timers.current.line = now;
      const pulled = (reach: number, share: number) => pts.map((p, i) => {
        const v = toWorld(tiles, p, current.current[i]);
        const toCamera = camera.position.clone().sub(v);
        const dist = toCamera.length();
        return v.addScaledVector(toCamera.normalize(), Math.min(reach, dist * share));
      });
      setLine(pulled(PULL_TOWARD_CAMERA_M, 0.05));
      setGhost(pulled(GHOST_REACH_M, 0.15));
      const from = indexAt(pts, travelRef.current - UNDER_MARKER_M).i;
      const to = Math.min(pts.length - 1, indexAt(pts, travelRef.current + UNDER_MARKER_M).i + 1);
      setUnder((prev) => (prev[0] === from && prev[1] === to ? prev : [from, to]));
    }
    if (now - timers.current.credit > 1000) {
      timers.current.credit = now;
      const list = tiles.getAttributions() as { type: string; value: string }[];
      onCredit(list.filter((x) => x.type === 'string').map((x) => x.value).join('; '));
    }

    if (current.current.length && marker.current) {
      const { i, f } = indexAt(pts, travelRef.current);
      const rider = toWorld(tiles, pts[i], current.current[i]).lerp(toWorld(tiles, pts[i + 1], current.current[i + 1]), f);
      // Tip on the line.
      marker.current.position.copy(rider);
      marker.current.position.y += MARKER_HEIGHT_M / 2;
      if (followRef.current && controls.current) {
        const want = desired.current;
        if (!wasFollowing.current && posed.current) {
          want.setFromVector3(camera.position.clone().sub(controls.current.target));
          want.phi = THREE.MathUtils.clamp(want.phi, 0.1, 1.4);
        } else if (!wasFollowing.current) {
          // Drop to a low, drone-like angle: about 22 degrees above the rider.
          const flat = camera.position.clone().sub(controls.current.target).setY(0).normalize();
          want.setFromVector3(flat.multiplyScalar(1500).setY(620));
        } else {
          // Whatever the mouse changed since last frame.
          const seen = new THREE.Spherical().setFromVector3(camera.position.clone().sub(controls.current.target));
          const turn = seen.theta - applied.current.theta;
          want.theta += Math.atan2(Math.sin(turn), Math.cos(turn));
          want.phi = THREE.MathUtils.clamp(want.phi + seen.phi - applied.current.phi, 0.1, 1.4);
          want.radius = THREE.MathUtils.clamp(want.radius * (seen.radius / applied.current.radius), 150, 40000);
        }
        controls.current.target.lerp(rider.clone().setY(rider.y + 25), 1 - Math.exp(-dt / 0.35)); // just above the road
        camera.position.setFromSpherical(want).add(controls.current.target);
        camera.position.y += lift.current.now;
        controls.current.update();
      }
      wasFollowing.current = followRef.current;
    }

    // Keep the camera out of the mountain: inside the mesh it renders as see-through shards.
    const orbit = controls.current;
    if (orbit) {
      const l = lift.current;
      if (now - l.checked > RIDGE_CHECK_MS) {
        l.checked = now;
        raycaster.set(new THREE.Vector3(camera.position.x, 9000, camera.position.z), DOWN);
        const ground = raycaster.intersectObject(tiles.group, true)[0];
        l.ground = ground ? ground.point.y : -Infinity;
        if (followRef.current) {
          // Rise while a ridge hides the rider or the ground is close; ease back down slowly.
          const from = orbit.target.clone().add(new THREE.Vector3(0, 60, 0));
          const toCamera = camera.position.clone().sub(from);
          const reach = toCamera.length();
          raycaster.set(from, toCamera.normalize());
          raycaster.far = reach;
          const hidden = raycaster.intersectObject(tiles.group, true).length > 0;
          raycaster.far = Infinity;
          const flatDist = Math.hypot(camera.position.x - orbit.target.x, camera.position.z - orbit.target.z);
          const unlifted = camera.position.y - l.now;
          const needed = Math.max(0, l.ground + CAMERA_CLEARANCE_M - unlifted);
          // never past 45 degrees: with half-loaded tiles the rider can sit inside the mesh
          const most = Math.max(needed, flatDist - (unlifted - orbit.target.y));
          l.goal = THREE.MathUtils.clamp(Math.max(needed, hidden ? l.now + reach * 0.05 : l.goal - reach * 0.002), 0, Math.max(0, most));
        }
      }
      if (followRef.current) {
        const before = l.now;
        l.now += (l.goal - l.now) * (1 - Math.exp(-dt / 0.6));
        camera.position.y += l.now - before;
      } else {
        l.now = l.goal = 0;
      }
      // Hard floor: ease up to the normal clearance, but never sit inside the ground.
      const floor = l.ground + (followRef.current ? 40 : CAMERA_CLEARANCE_M);
      if (camera.position.y < floor) camera.position.y = floor;
      orbit.update();
      applied.current.setFromVector3(camera.position.clone().sub(orbit.target));
      if (active && !takeView.current) {
        const o = camera.position.clone().sub(orbit.target);
        const look = orbit.target.clone().sub(here);
        viewRef.current = {
          east: look.dot(east),
          north: look.dot(north),
          bearing: Math.atan2(o.dot(east), o.dot(north)),
          phi: Math.acos(THREE.MathUtils.clamp(o.y / o.length(), -1, 1)),
          dist: o.length(),
          travelM: travelRef.current,
        };
      }
    }
  });

  const colours = useMemo(() => smoothGradients(pts, smoothWindowM).map((g) => colourForGradient(g)), [pts, smoothWindowM]);
  const labels = useMemo(() => {
    const out: { i: number; text: string }[] = [{ i: 0, text: `Start · ${Math.round(pts[0].elevationM)}m` }];
    const total = pts[pts.length - 1].distanceM;
    for (let km = 4; km * 1000 < total - 1000; km += 4) out.push({ i: indexAt(pts, km * 1000).i, text: `${km}km · ${Math.round(pts[indexAt(pts, km * 1000).i].elevationM)}m` });
    out.push({ i: pts.length - 1, text: `${name} · ${Math.round(pts[pts.length - 1].elevationM)}m` });
    return out;
  }, [pts, name]);

  return (
    <>
      {tiles && <primitive object={tiles.group} />}
      {line && (
        <>
          {/* faint copy, so bends just hidden by trees or a crest still read */}
          {ghost && <Line points={ghost} vertexColors={colours} lineWidth={2} transparent opacity={0.35} renderOrder={1} />}
          <Line points={line} vertexColors={colours} lineWidth={5} renderOrder={2} />
          <Line points={line.slice(under[0], under[1] + 1)} vertexColors={colours.slice(under[0], under[1] + 1)} lineWidth={5} depthTest={false} renderOrder={2} />
          {labels.map((l) => (
            <Label key={l.text} at={line[l.i]} text={l.text} />
          ))}
        </>
      )}
      <mesh ref={marker} rotation={[Math.PI, 0, 0]} renderOrder={4}>
        <coneGeometry args={[22, MARKER_HEIGHT_M, 16]} />
        {/* transparent so it is drawn after the faint route copy, which would otherwise cross it */}
        <meshBasicMaterial color="#fff" transparent depthTest={false} />
      </mesh>
      <OrbitControls ref={controls} enableDamping dampingFactor={0.08} maxPolarAngle={1.4} minDistance={150} maxDistance={40000} />
    </>
  );
}

export default function PhotoScene({ slug, name, apiKey, active, onTravelChange, syncDistanceM, startDistanceM, playing, onPlayingChange: setPlaying, viewRef, onFail, smoothing, onSmoothingChange }: {
  slug: string;
  name: string;
  apiKey: string;
  /** False while another viewer is on top: stop drawing, keep the loaded tiles. */
  active: boolean;
  onTravelChange?: (info: TravelInfo) => void;
  /** Position set by the other viewer while this one is hidden. */
  syncDistanceM?: number;
  /** Position on first open. */
  startDistanceM: number;
  /** Play state, shared with the other viewer. */
  playing: boolean;
  onPlayingChange: (playing: boolean) => void;
  viewRef: React.MutableRefObject<ViewPose | null>;
  /** Smoothing slider value, shared with the other viewer. */
  smoothing: number;
  onSmoothingChange: (value: number) => void;
  /** Google could not be loaded at all. */
  onFail: () => void;
}) {
  const [pts, setPts] = useState<Pt[] | null>(null);
  const [travel, setTravel] = useState(startDistanceM);
  const [credit, setCredit] = useState('');
  const travelRef = useRef(0);
  const followRef = useRef(startDistanceM > 0);
  const resetRef = useRef(false);
  travelRef.current = travel;
  const smoothWindowM = Math.round(smoothing / SMOOTH_STEP_M) * SMOOTH_STEP_M;

  useEffect(() => {
    if (playing && pts && travel >= pts[pts.length - 1].distanceM) setPlaying(false);
  }, [playing, pts, travel, setPlaying]);

  // Picking up Play from the other view: follow the rider.
  useEffect(() => {
    if (playing) followRef.current = true;
  }, [playing]);

  useEffect(() => {
    if (syncDistanceM === undefined || syncDistanceM === travelRef.current) return;
    followRef.current = true;
    setTravel(syncDistanceM);
  }, [syncDistanceM]);

  useEffect(() => {
    fetch(`/climbs/routes/${slug}.json`).then((r) => r.json()).then((d) => setPts(d.points));
  }, [slug]);

  useEffect(() => {
    if (!playing || !pts) return;
    const total = pts[pts.length - 1].distanceM;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const step = ((now - last) / (PLAY_DURATION_S * 1000)) * total;
      last = now;
      setTravel((prev) => Math.min(total, prev + step));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, pts]);

  useEffect(() => {
    if (!pts || !onTravelChange) return;
    const { i, f } = indexAt(pts, travel);
    const mix = (a: number, b: number) => a + (b - a) * f;
    onTravelChange({ distanceM: travel, gradientPct: mix(pts[i].gradientPct, pts[i + 1].gradientPct), elevationM: mix(pts[i].elevationM, pts[i + 1].elevationM) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pts, travel]);

  if (!pts) return null;
  const total = pts[pts.length - 1].distanceM;

  return (
    <div style={{ width: '100%', height: '100%', position: 'relative', background: '#8fbbe8' }}>
      <div className="map-top-right" style={{ position: 'absolute', top: 10, right: 10, zIndex: 10 }}>
        <button
          onClick={() => { setPlaying(false); followRef.current = false; resetRef.current = true; }}
          style={{ padding: '8px 16px', background: '#555', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer' }}
        >
          Overview
        </button>
      </div>
      <div className="map-overlay-stack" style={{ bottom: 34 }}>
        <div className="map-overlay">
          <span>Travel along route</span>
          <input
            type="range" min={0} max={total} step={20} value={travel} className="map-overlay-slider"
            onChange={(e) => { setPlaying(false); followRef.current = true; setTravel(Number(e.target.value)); }}
          />
          <span style={{ minWidth: 60, textAlign: 'right' }}>{(travel / 1000).toFixed(1)}km</span>
          <button
            onClick={() => { followRef.current = true; if (travel >= total) setTravel(0); setPlaying(!playing); }}
            style={{ padding: '4px 12px', background: playing ? '#555' : '#12b05f', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}
          >
            {playing ? 'Pause' : 'Play'}
          </button>
        </div>
        <div className="map-overlay">
          <span>Smoothing</span>
          <input
            type="range" min={0} max={MAX_SMOOTHING_M} step={1} value={smoothing} className="map-overlay-slider"
            onChange={(e) => onSmoothingChange(Number(e.target.value))}
          />
          <span style={{ minWidth: 46, textAlign: 'right' }}>{smoothWindowM === 0 ? 'off' : `${smoothWindowM}m`}</span>
        </div>
      </div>
      {/* Google's required credit */}
      <div style={{ position: 'absolute', left: 8, right: 8, bottom: 6, zIndex: 10, display: 'flex', gap: 8, fontSize: 11, color: '#fff', textShadow: '0 0 3px #000', pointerEvents: 'none' }}>
        <b style={{ fontSize: 14 }}>Google Maps</b>
        <span style={{ alignSelf: 'center' }}>{credit}</span>
      </div>
      <Canvas frameloop={active ? 'always' : 'never'} camera={{ fov: 45, near: 5, far: 400000 }} gl={{ antialias: true, logarithmicDepthBuffer: true }}>
        <color attach="background" args={['#8fbbe8']} />
        <World name={name} apiKey={apiKey} pts={pts} smoothWindowM={smoothWindowM} active={active} viewRef={viewRef} playing={playing} travelRef={travelRef} followRef={followRef} resetRef={resetRef} onFail={onFail} onCredit={setCredit} />
      </Canvas>
    </div>
  );
}
