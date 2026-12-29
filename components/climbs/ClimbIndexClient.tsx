'use client';

import { useMemo, useState } from 'react';

export interface ClimbIndexItem {
  slug: string;
  name: string;
  cat: string;
  len: number;
  grad: number;
  /** Metres climbed from the foot to the top (length × average gradient). */
  gain: number;
  race: 'tdf' | 'giro' | 'vuelta';
  raceLabel: string;
  /** Race years this climb features in, e.g. [2026] or [2026, 2027]. */
  years: number[];
  /** True once this climb has real, verified route data and its own detail
   *  page. Vuelta climbs all qualify; Giro/Tour climbs qualify per-slug
   *  once they have GPX-processed route data — the rest render greyed
   *  out and non-clickable until their pages land. */
  ready: boolean;
  /** Pre-folded "name + range", lowercase, accents stripped — matches the
   *  source's own data-h attribute, computed once rather than per keystroke. */
  haystack: string;
}

const RACE_CHIPS: { key: 'all' | 'tdf' | 'giro' | 'vuelta'; label: string; disabled?: boolean }[] = [
  { key: 'all', label: 'All' },
  { key: 'giro', label: 'Giro' },
  { key: 'tdf', label: 'Tour' },
  { key: 'vuelta', label: 'Vuelta' },
];

const YEAR_CHIPS = [2026, 2027];

type SortKey = 'cat' | 'name' | 'len' | 'grad' | 'gain' | 'event' | 'year';
const COLUMNS: { key: SortKey; label: string }[] = [
  { key: 'cat', label: 'Category' },
  { key: 'name', label: 'Climb' },
  { key: 'len', label: 'Length' },
  { key: 'grad', label: 'Gradient' },
  { key: 'gain', label: 'Vert climb' },
  { key: 'event', label: 'Event' },
  { key: 'year', label: 'Year' },
];
// Hardest first when ascending: HC, then the Vuelta's ESP, Cat1, Cat2, unconfirmed last.
const CAT_RANK: Record<string, number> = { HC: 0, ESP: 1, Cat1: 2, Cat2: 3, TBC: 4 };

function cmp(a: ClimbIndexItem, b: ClimbIndexItem, key: SortKey): number {
  switch (key) {
    case 'cat': return (CAT_RANK[a.cat] ?? 9) - (CAT_RANK[b.cat] ?? 9);
    case 'name': return fold(a.name).localeCompare(fold(b.name));
    case 'len': return a.len - b.len;
    case 'grad': return a.grad - b.grad;
    case 'gain': return a.gain - b.gain;
    case 'event': return a.raceLabel.localeCompare(b.raceLabel);
    case 'year': return Math.min(...a.years) - Math.min(...b.years);
  }
}

function fold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

export default function ClimbIndexClient({ climbs }: { climbs: ClimbIndexItem[] }) {
  const [query, setQuery] = useState('');
  const [race, setRace] = useState<'all' | 'tdf' | 'giro' | 'vuelta'>('all');

  // Year chips are toggles, independent of the race chips: none selected = any year.
  const [years, setYears] = useState<number[]>([]);
  const toggleYear = (y: number) =>
    setYears((cur) => (cur.includes(y) ? cur.filter((v) => v !== y) : [...cur, y]));

  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'name', dir: 1 });
  const onSort = (key: SortKey) =>
    setSort((cur) => (cur.key === key ? { key, dir: (cur.dir * -1) as 1 | -1 } : { key, dir: 1 }));

  const filtered = useMemo(() => {
    const q = fold(query.trim());
    const list = climbs.filter((c) => {
      const okQ = !q || c.haystack.indexOf(q) !== -1;
      const okR = race === 'all' || c.race === race;
      const okY = years.length === 0 || c.years.some((y) => years.includes(y));
      return okQ && okR && okY;
    });
    // Sort applies after filtering; ties fall back to A–Z by name.
    return list.sort((a, b) => sort.dir * cmp(a, b, sort.key) || fold(a.name).localeCompare(fold(b.name)));
  }, [climbs, query, race, years, sort]);

  return (
    <>
      <div className="ci-tools">
        <input
          id="ci-search"
          type="search"
          autoComplete="off"
          placeholder="Search a climb — try Galibier, Tourmalet, Aitana…"
          aria-label="Search climbs"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {RACE_CHIPS.map((chip) => (
          <button
            key={chip.key}
            type="button"
            disabled={chip.disabled}
            title={chip.disabled ? 'Climb pages for this race are still being built' : undefined}
            data-race={chip.key}
            className={`ci-chip${race === chip.key ? ' active' : ''}${chip.disabled ? ' ci-chip-disabled' : ''}`}
            onClick={() => setRace(chip.key)}
          >
            {chip.label}
          </button>
        ))}
        <span className="ci-sep" aria-hidden="true" />
        {YEAR_CHIPS.map((y) => (
          <button
            key={y}
            type="button"
            aria-pressed={years.includes(y)}
            className={`ci-chip ci-chip-year${years.includes(y) ? ' active' : ''}`}
            onClick={() => toggleYear(y)}
          >
            {y}
          </button>
        ))}
      </div>

      <div className="ci-count">{filtered.length} {filtered.length === 1 ? 'climb' : 'climbs'}</div>

      <div className="ci-head" role="group" aria-label="Sort climbs">
        {COLUMNS.map((col) => {
          const active = sort.key === col.key;
          return (
            <button
              key={col.key}
              type="button"
              data-col={col.key}
              className={`ci-sort${active ? ' active' : ''}`}
              aria-label={`Sort by ${col.label}`}
              aria-pressed={active}
              onClick={() => onSort(col.key)}
            >
              {col.label}
              <span className="ci-arrow" aria-hidden="true">{active ? (sort.dir === 1 ? '▲' : '▼') : '⇅'}</span>
            </button>
          );
        })}
      </div>

      <ul className="ci-list">
        {filtered.map((c) => {
          const inner = (
            <>
              <span className={`cc-cat cat-${c.cat.toLowerCase()}`}>{c.cat}</span>
              <span className="ci-name">
                {c.name}
                {!c.ready && <span className="ci-soon"> · coming soon</span>}
              </span>
              <span className="ci-cell" data-col="len">{c.len}km</span>
              <span className="ci-cell" data-col="grad">{c.grad}%</span>
              <span className="ci-cell" data-col="elev">{c.gain.toLocaleString()}m</span>
              <span className="ci-cell" data-col="event">{c.raceLabel}</span>
              <span className="ci-cell" data-col="year">{c.years.join(', ')}</span>
            </>
          );
          return (
            <li key={c.slug}>
              {c.ready ? (
                <a href={`/climbs/${c.slug}`}>{inner}</a>
              ) : (
                <div className="ci-row-disabled" aria-disabled="true">
                  {inner}
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {filtered.length === 0 && (
        <div className="ci-none">No climb matches that. Try part of the name — &ldquo;tourmalet&rdquo;, &ldquo;aitana&rdquo;, &ldquo;giau&rdquo;.</div>
      )}
    </>
  );
}
