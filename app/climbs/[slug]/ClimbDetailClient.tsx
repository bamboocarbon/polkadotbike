'use client';

/**
 * The 3D climb detail page — reached from every ready climb card and the
 * /climbs index (see ClimbCard.tsx and ClimbIndexClient.tsx). Moved here
 * from app/climb-debug-3d/[slug] 2026-08-15, once it became clear this
 * *is* the live climb-detail page, not a scratch tool — see
 * project_cyclegear_climb_3d.md memory. metadata/generateMetadata lives in
 * the sibling page.tsx (a Server Component) since this file is 'use client'.
 *
 * 2026-08-13: contained the 3D view inside the site's own hero/AADS chrome
 * (was full-viewport) and added a gear-achievability panel wired to the
 * "travel along route" slider, reusing the real ClimbPlanner gear-ratio
 * logic and AchievabilityCards component rather than reinventing it. Later
 * the same day: the panel grew a Setup/Gears toggle — Setup reuses the real
 * Climb Planner's own ClimbConfigPanel (brand/groupset/cadence/weight/etc,
 * extracted out of ClimbPlanner.tsx so both pages share one form), Gears
 * shows the resulting AchievabilityCards driven by that setup at the live
 * travel gradient (not a manual slider — that's the whole point of
 * scrubbing the route).
 */
import dynamic from 'next/dynamic';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import type { TravelInfo, ViewPose } from '../DebugScene';
import AADSUnit from '@/components/AADSUnit';
import Footer from '@/components/Footer';
import AchievabilityCards from '@/components/climb/AchievabilityCards';
import ClimbConfigPanel from '@/components/climb/ClimbConfigPanel';
import PersonalisedClimbReport from '@/components/climb/PersonalisedClimbReport';
import BuyCard from '@/components/climb/BuyCard';
import { computeClimbGears, computeBuyInfo } from '@/lib/climbGearCalc';
import { ClimbCalcState, defaultClimbState, initClimbStateFromShared, BRAND_LABELS } from '@/lib/climbCalcState';
import { readSharedSetup, writeSharedSetup } from '@/lib/sharedSetup';
import { lbsToKg } from '@/lib/units';
import '@/components/climb/climb.css';

const DebugScene = dynamic(() => import('../DebugScene'), { ssr: false });
const PhotoScene = dynamic(() => import('../PhotoScene'), { ssr: false });

// Google photo view. On the live site the key comes from /api/photo, which caps loads per month
// (worker/photo.js). `next dev` has no Worker, so it uses the key in .env.local; the NODE_ENV
// check keeps that key out of the built site.
const PHOTO_CATS = new Set(['HC', 'ESP']);
// Besides HC and ESP, climbs listed by name (Robin, 2026-12-30): everything at or above the Col du
// Soulor, by summit height at first and then by metres climbed, then hand-picked swaps. 2027 first, then 2026.
const PHOTO_SLUGS = new Set([
  'gavia-ponte-di-legno',
  'col-du-tourmalet-2027',
  'col-de-portet',
  'mortirolo-mazzo',
  'col-du-pre',
  'zoncolan-ovaro',
  'montee-de-bisanne',
  'piani-di-bobbio',
  'col-de-la-colombiere',
  'hourquette-d-ancizan',
  'forca-di-presta',
  'col-de-soudet',
  'passo-dei-due-santi-zeri',
  'madonna-di-campiglio',
  'grand-colombier',
  'col-de-la-lusette',
  'col-de-burdincurutcheta',
  'col-du-soulor',
  'subiaco-monte-livata',
  'sarnano-sassotetto',
  // 2026
  'penas-blancas',
  'piancavallo',
  'port-denvalira',
  'passo-falzarego',
  'coll-dordino',
  'aramon-valdelinares',
  'font-romeu',
  'orcieres-merlette',
  'collada-de-beixalis',
  'pila',
  'col-de-toses-collada-de-toses',
  'alto-de-velefique',
  'forcella-staulanza',
  'puerto-de-el-duque',
  'blockhaus',
  'col-du-noyer',
  'cari',
  'col-du-saint-barthelemy',
  'passo-duran',
  'verrogne',
  'puy-mary-pas-de-peyrol',
  'col-de-mont-louis',
  'col-du-telegraphe',
  'puerto-de-san-rafael',
  'coi',
  'col-daspin',
  'puerto-de-el-purche',
]);
const PHOTO_DEV_KEY = process.env.NODE_ENV === 'development' ? process.env.NEXT_PUBLIC_GOOGLE_TILES_KEY : undefined;
const PHOTO_USED_UP = 'Photo view isn’t available just now — showing 3D View.';

// Time constant (ms) for easing the displayed gradient toward its true
// live value — same reasoning as DebugScene's FLY_SMOOTH_TAU_MS. During
// autoplay, travel.gradientPct arrives fresh every animation frame (~60/s),
// and the Gears panel derives every sprocket's watts/speed/badge from it
// directly, so without this the whole panel flickers/reorders in lockstep
// with each frame's tiny gradient change instead of gliding. The manual
// slider still feeds this same ease (a brief, barely-noticeable lag on a
// discrete drag), which is preferable to two different gradient sources
// for the same readout.
const GRADIENT_SMOOTH_TAU_MS = 600;

// Eases a number toward `target` over `tauMs` (exponential, frame-rate
// independent) instead of snapping to it on every update. `snap`, when
// true on a given render, jumps straight to `target` instead of easing —
// used for the very first real gradient (travel arrives as null until the
// route loads, so without this the panel would visibly ease up from 0 to
// the climb's actual starting gradient on every page load).
function useSmoothedValue(target: number, tauMs: number, snap = false): number {
  const [value, setValue] = useState(target);
  const stateRef = useRef({ value: target, target, last: performance.now() });
  stateRef.current.target = target;
  if (snap) stateRef.current.value = target;
  useEffect(() => {
    let raf = 0;
    const tick = (now: number) => {
      const s = stateRef.current;
      const dt = now - s.last;
      s.last = now;
      const alpha = 1 - Math.exp(-dt / tauMs);
      s.value += (s.target - s.value) * alpha;
      setValue(s.value);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [tauMs]);
  return snap ? target : value;
}

// "Route (flat map)" was dropped sitewide (2026-08-27) — the gradient-line
// redesign (trialled on col-de-sarenne, see DebugScene.tsx) superseded its
// old job everywhere, not just on that one climb. Plan itself was dropped
// sitewide (2026-09-16, Robin) — 3D View is now the only map view besides
// Wedge, and the one the page opens on.
const STOPS = [
  { key: 'B-3d', label: '3D View', state: 'B' as const, mapStyle: 'terrain' as const },
  { key: 'C', label: 'Wedge', state: 'C' as const, mapStyle: 'flat' as const },
];

// For the hidden viewer: it may not start or stop the shared Play.
const ignore = () => {};

interface ClimbDetailClientProps {
  name: string;
  cat: string;
  summary: string;
}

export default function ClimbDetailClient({ name, cat, summary }: ClimbDetailClientProps) {
  const params = useParams<{ slug: string }>();
  const slug = params.slug;
  const [stopKey, setStopKey] = useState<string>('B-3d');
  // One position shared by every viewer: the one on screen sets it, the hidden one follows.
  const [travel, setTravel] = useState<TravelInfo | null>(null);
  // Play is shared too, so it carries on through a switch of view (at that view's own speed).
  const [playing, setPlaying] = useState(false);
  const [smoothing, setSmoothing] = useState(0);
  // Camera view handed between 3D View and Photo view on switching.
  const viewRef = useRef<ViewPose | null>(null);
  const [S, setS] = useState<ClimbCalcState>(defaultClimbState);
  const [setupInitDone, setSetupInitDone] = useState(false);
  const [panelTab, setPanelTab] = useState<'setup' | 'gears'>('gears');
  const photoClimb = PHOTO_CATS.has(cat) || PHOTO_SLUGS.has(slug);
  const [liveKey, setLiveKey] = useState<string>();
  const [photoAvailable, setPhotoAvailable] = useState(false);
  const [photoNote, setPhotoNote] = useState('');
  const photoKey = photoClimb ? PHOTO_DEV_KEY ?? liveKey : undefined;
  const showPhotoButton = photoClimb && (!!photoKey || photoAvailable);
  useEffect(() => {
    if (!photoClimb || PHOTO_DEV_KEY) return;
    fetch('/api/photo')
      .then((r) => r.json())
      .then((d) => setPhotoAvailable(!!d.available))
      .catch(() => {});
  }, [photoClimb]);
  const isPhoto = stopKey === 'photo' && !!photoKey;
  // Photo view loads on first use (each load is billed), then stays running so switching is instant.
  const [photoOpened, setPhotoOpened] = useState(false);
  if (isPhoto && !photoOpened) setPhotoOpened(true);
  // While Photo view is up, leave the other viewer on whichever stop it was showing.
  const lastStopRef = useRef(STOPS[0]);
  const stop = STOPS.find((s) => s.key === stopKey) ?? lastStopRef.current;
  lastStopRef.current = stop;
  // The first opening on a page claims one of the month's loads.
  const claiming = useRef(false);
  const openPhoto = async () => {
    setPhotoNote('');
    if (!photoKey) {
      if (claiming.current) return;
      claiming.current = true;
      const key = await fetch('/api/photo', { method: 'POST' })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d?.key as string | undefined)
        .catch(() => undefined);
      claiming.current = false;
      if (!key) {
        setPhotoAvailable(false);
        setPhotoNote(PHOTO_USED_UP);
        return;
      }
      setLiveKey(key);
    }
    setStopKey('photo');
  };
  const photoFailed = () => {
    setStopKey(STOPS[0].key);
    setPhotoOpened(false);
    setLiveKey(undefined);
    setPhotoAvailable(false);
    setPhotoNote(PHOTO_USED_UP);
  };
  const influences: [number, number] = stop.state === 'B' ? [1, 0] : [0, 1];
  const rawGradientPct = travel?.gradientPct ?? 0;
  // travel is null until the route loads, so its first-ever non-null value
  // is the climb's real starting gradient, not a change to ease toward —
  // snap straight to it. Reset per slug so navigating client-side between
  // climbs doesn't inherit the previous one's "already had travel" state.
  const hadTravelRef = useRef(false);
  const isFirstTravel = !hadTravelRef.current && travel !== null;
  if (travel !== null) hadTravelRef.current = true;
  useEffect(() => {
    hadTravelRef.current = false;
  }, [slug]);
  const gradientPct = useSmoothedValue(rawGradientPct, GRADIENT_SMOOTH_TAU_MS, isFirstTravel);
  const gears = useMemo(() => computeClimbGears(S, gradientPct), [S, gradientPct]);
  const buyInfo = useMemo(() => computeBuyInfo(S, gears), [S, gears]);

  // Inherit whatever setup was last used on the Gear Calculator / Climb
  // Planner / Comparator (cg_shared) — mirrors ClimbPlanner.tsx's own init
  // effect (see initClimbStateFromShared), but no URL params here since
  // this page's URL is just the climb slug. Deliberately a useEffect, not a
  // useState lazy initializer, so the first render matches SSR (defaults)
  // and avoids a hydration mismatch — the swap to the real shared setup
  // happens right after mount, same pattern ClimbPlanner.tsx uses.
  useEffect(() => {
    setS(initClimbStateFromShared(new URLSearchParams(), readSharedSetup()));
    setSetupInitDone(true);
  }, []);

  // Write our own setup fields back to cg_shared (debounced, same reasoning
  // as ClimbPlanner.tsx: avoid tripping WebKit's shared history.replaceState
  // rate limit during a fast slider drag) — but never gradient/distance,
  // which this tool doesn't expose (gradient comes live from the route) and
  // shouldn't overwrite what the other calculators have set for those.
  useEffect(() => {
    if (!setupInitDone) return;
    const t = setTimeout(() => {
      const bodyKgVal = S.weightUnit === 'lbs' ? lbsToKg(S.bodyRaw) : S.bodyRaw;
      const bikeKgVal = S.weightUnit === 'lbs' ? lbsToKg(S.bikeRaw) : S.bikeRaw;
      writeSharedSetup({
        d: S.discipline,
        b: S.brand,
        g: S.groupset || '',
        cr: S.crIdx,
        cs: S.cassetteLabel || '',
        w: String(S.wheelCirc),
        cad: String(S.cadence),
        pw: String(S.power),
        wt: (bodyKgVal + bikeKgVal).toFixed(2),
        bwt: bodyKgVal.toFixed(2),
        bkw: bikeKgVal.toFixed(2),
        wunit: S.weightUnit,
        cda: S.cda,
        crr: S.crr,
        ck: String(S.crankLen),
        cust: { ct: S.cust.crankType, big: S.cust.big, small: S.cust.small, cass: S.cust.cassetteText },
      });
    }, 200);
    return () => clearTimeout(t);
  }, [S, setupInitDone]);

  return (
    <>
      <div className="hero climb-detail-hero">
        <h1>
          {name}
          <br />
          <span className="climb-kicker">3D Climb Visualiser</span>
        </h1>
      </div>

      <div className="container" style={{ maxWidth: 1400, paddingBottom: 0 }}>
        <p className="climb-summary">{summary}</p>
        <PersonalisedClimbReport slug={slug} S={S} gears={gears} />
      </div>

      <div className="container" style={{ maxWidth: 1400 }}>
        <div className="climb-detail-grid">
          <div>
            <div className="glass" style={{ position: 'relative', height: 640, overflow: 'hidden' }}>
              <div className="map-view-btns" style={{ position: 'absolute', top: 10, left: 10, zIndex: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {[...STOPS, ...(showPhotoButton ? [{ key: 'photo', label: 'Photo view' }] : [])].map((s) => (
                  <button
                    key={s.key}
                    onClick={() => (s.key === 'photo' ? openPhoto() : setStopKey(s.key))}
                    style={{
                      padding: '8px 16px',
                      background: stopKey === s.key ? '#3b82f6' : '#333',
                      color: '#fff',
                      border: 'none',
                      borderRadius: 6,
                      cursor: 'pointer',
                      fontSize: 13,
                    }}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
              {photoNote && !isPhoto && (
                <div style={{ position: 'absolute', top: 92, left: 10, zIndex: 12, background: '#333', color: '#fff', padding: '8px 12px', borderRadius: 6, fontSize: 13 }}>
                  {photoNote}
                </div>
              )}
              <div style={{ position: 'absolute', inset: 0, visibility: isPhoto ? 'hidden' : 'visible' }}>
                <DebugScene key={slug} slug={slug} influences={influences} state={stop.state} mapStyle={stop.mapStyle} onTravelChange={isPhoto ? undefined : setTravel} syncDistanceM={isPhoto ? travel?.distanceM : undefined} playing={!isPhoto && playing} onPlayingChange={isPhoto ? ignore : setPlaying} viewRef={showPhotoButton ? viewRef : undefined} viewActive={!isPhoto} smoothing={smoothing} onSmoothingChange={setSmoothing} />
              </div>
              {photoKey && photoOpened && (
                <div style={{ position: 'absolute', inset: 0, visibility: isPhoto ? 'visible' : 'hidden' }}>
                  <PhotoScene key={slug} slug={slug} name={name} apiKey={photoKey} onFail={photoFailed} active={isPhoto} onTravelChange={isPhoto ? setTravel : undefined} syncDistanceM={isPhoto ? undefined : travel?.distanceM} playing={isPhoto && playing} onPlayingChange={isPhoto ? setPlaying : ignore} viewRef={viewRef} startDistanceM={travel?.distanceM ?? 0} smoothing={smoothing} onSmoothingChange={setSmoothing} />
                </div>
              )}
            </div>
            {buyInfo && (
              <div style={{ marginTop: 16 }}>
                <BuyCard buyInfo={buyInfo} />
              </div>
            )}
          </div>

          <div>
            <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
              <button
                onClick={() => setPanelTab('setup')}
                style={{
                  flex: 1, padding: '8px 0', background: panelTab === 'setup' ? '#3b82f6' : '#333', color: '#fff',
                  border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontWeight: 600,
                }}
              >
                Setup
              </button>
              <button
                onClick={() => setPanelTab('gears')}
                style={{
                  flex: 1, padding: '8px 0', background: panelTab === 'gears' ? '#3b82f6' : '#333', color: '#fff',
                  border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontWeight: 600,
                }}
              >
                Gears
              </button>
            </div>

            {panelTab === 'setup' && <ClimbConfigPanel S={S} setS={setS} showClimbFields={false} />}

            {panelTab === 'gears' && (
              <div
                className="glass"
                style={{ padding: 16, position: 'sticky', top: 'calc(var(--header-h) + 16px)', maxHeight: 'calc(100vh - var(--header-h) - 28px)', overflowY: 'auto', overflowX: 'hidden' }}
              >
                <div style={{ fontSize: 20, fontWeight: 700, color: '#fff', marginBottom: 6 }}>{name}</div>
                <div style={{ fontSize: 22, fontWeight: 800, color: '#fff', marginBottom: 2 }}>
                  {gradientPct >= 0 ? '+' : ''}
                  {gradientPct.toFixed(1)}% gradient
                </div>
                <div style={{ fontSize: 13, color: 'var(--sec)', marginBottom: 14 }}>
                  {travel ? `${(travel.distanceM / 1000).toFixed(1)}km · ${Math.round(travel.elevationM)}m` : 'move the slider'}
                </div>
                {gears ? (
                  <AchievabilityCards
                    bigGears={gears.bigGears}
                    smallGears={gears.smallGears}
                    outer={gears.outer}
                    inner={gears.inner}
                    isSingle={gears.isSingle}
                    userPwr={S.power}
                  />
                ) : (
                  <div style={{ padding: 40, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
                    Switch to Setup and choose a groupset (or enter a valid custom cassette) to see gear achievability
                  </div>
                )}
                <p style={{ fontSize: 11, color: 'var(--muted)', marginTop: 12 }}>
                  {BRAND_LABELS[S.brand]}, {S.power}W, {(S.bodyRaw + S.bikeRaw).toFixed(0)}
                  {S.weightUnit} all-up — set on the Setup tab.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>

      <AADSUnit />

      <div className="container" style={{ maxWidth: 1400 }}>
        <div className="climb-detail-grid climb-guide-box">
          <div>
            <div style={{ fontSize: 13, fontWeight: 800, textTransform: 'uppercase', letterSpacing: 1.2, color: 'var(--accent-light)', marginBottom: 10 }}>
              How to use the map
            </div>
            <ul className="controls" style={{ margin: 0 }}>
              <li><b>3D View</b> — the climb over real 3D elevation data, drag the slider under the map to travel along it.</li>
              <li><b>Wedge</b> — a side-on profile of the climb, showing gradient as a rising wedge.</li>
              <li>Whichever view is open, dragging the slider moves you along the climb — the gradient, distance and elevation readouts on the right update live as you go.</li>
              <li><b>Smoothing</b> (bottom-right of the map) — averages the gradient colour band over a distance window from 0 (off) up to 1000m, so noisy raw gradient data reads as a cleaner gradient.</li>
            </ul>
          </div>

          <div>
            <div style={{ fontSize: 13, fontWeight: 800, textTransform: 'uppercase', letterSpacing: 1.2, color: 'var(--accent-light)', marginBottom: 10 }}>
              How to use Setup &amp; Gears
            </div>
            <ul className="controls" style={{ margin: 0 }}>
              <li><b>Setup</b> — enter your groupset, weight, power and cadence. This is the same setup used across the Gear Calculator, Climb Planner and Comparator, so it carries over automatically.</li>
              <li><b>Gears</b> — shows which of your gears are achievable at the current gradient as you drag the slider on the map, and flags the ones that are too hard or too easy.</li>
              <li>Switch to Setup first if you haven&apos;t entered a groupset yet — Gears needs it to work out achievability.</li>
            </ul>
          </div>
        </div>
      </div>

      <Footer
        attribution={
          <>
            <span className="pdb-brand">Polka<span className="pdb-dot">DOT</span>Bike</span> — 3D climb visualiser. Terrain and gradient are indicative.
          </>
        }
        links={[
          { href: '/', label: '← Gear Calculator' },
          { href: '/climb', label: 'Climb Planner' },
          { href: '/vuelta', label: 'Vuelta 2026' },
          { href: '/guide', label: 'Guide' },
          { href: '/about', label: 'About' },
          { href: '/contact', label: 'Contact' },
          { href: '/privacy', label: 'Privacy' },
          { href: '/disclaimer', label: 'Disclaimer' },
        ]}
      />
    </>
  );
}
