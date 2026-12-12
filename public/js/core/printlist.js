// The print list: bins grouped into identical printed parts, and its CSV export.

import { binMm, hasTab, heightMm } from './geometry.js';
import { referenceFor } from './reference.js';

const TAB_ORDER = ['none', 'full', 'left', 'right'];

/**
 * The printed part a bin is: { w, d, tab }.
 * Without a tab, a 2x3 and a 3x2 are the same part, so the footprint is
 * normalised to "short side x long side". With a tab the orientation matters:
 * w is the side that carries the tab, and tab is 'left', 'right', or 'full'
 * when that side is a single cell and the tab spans it.
 */
export function partOf(bin) {
  if (!hasTab(bin)) return { w: Math.min(bin.w, bin.d), d: Math.max(bin.w, bin.d), tab: 'none' };
  const sideways = bin.tabWall === 'left' || bin.tabWall === 'right';
  const w = sideways ? bin.d : bin.w;
  const d = sideways ? bin.w : bin.d;
  return { w, d, tab: w === 1 ? 'full' : bin.tab };
}

/** Group bins that are the same printed part and height, with counts. */
export function groupBins(bins) {
  const groups = new Map();
  for (const bin of bins) {
    const part = partOf(bin);
    const key = `${part.w}x${part.d}x${bin.h}:${part.tab}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, ...part, h: bin.h, count: 0, bins: [] };
      groups.set(key, group);
    }
    group.count += 1;
    group.bins.push(bin);
  }
  return [...groups.values()].sort(
    (a, b) => a.w - b.w || a.d - b.d || a.h - b.h || TAB_ORDER.indexOf(a.tab) - TAB_ORDER.indexOf(b.tab),
  );
}

/**
 * The library file that can print a part { w, d, h, tab }, or null.
 * `models` is the server's list: { width, depth, tab, heights } per file.
 * A part without a tab may use a file in either orientation.
 */
export function modelFor(models, part) {
  const fits = (m, w, d) => !m.problem && m.width === w && m.depth === d && m.tab === part.tab && m.heights.includes(part.h);
  return models.find((m) => fits(m, part.w, part.d) || (part.tab === 'none' && fits(m, part.d, part.w))) || null;
}

export const tabText = (tab) => ({ none: 'no tab', full: 'tab', left: 'left tab', right: 'right tab' }[tab]);

/** "Screws x2; Bits" for the distinct non-empty values of one field. */
function tally(bins, field) {
  const counts = new Map();
  for (const bin of bins) {
    const value = (bin[field] || '').trim();
    if (value) counts.set(value, (counts.get(value) || 0) + 1);
  }
  return [...counts].map(([value, n]) => (n > 1 ? `${value} x${n}` : value)).join('; ');
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const CSV_COLUMNS = [
  'size', 'width_cells', 'depth_cells', 'height_u', 'tab',
  'width_mm', 'depth_mm', 'height_mm', 'count',
  'makerworld_profile', 'makerworld_plate', 'labels', 'colors', 'notes',
];

/**
 * One row per part and height. For parts with a tab, width is the side the
 * tab is on. height_mm is the body (7 mm per unit); the plate name carries the
 * overall height including the stacking lip.
 */
export function printListCsv(bins) {
  const rows = [CSV_COLUMNS];
  for (const g of groupBins(bins)) {
    const ref = referenceFor(g);
    rows.push([
      `${g.w}x${g.d}`, g.w, g.d, g.h, g.tab,
      binMm(g.w), binMm(g.d), heightMm(g.h), g.count,
      ref.missing ? '' : ref.listedAs,
      ref.missing ? '' : `${ref.plate} (${ref.plateName})`,
      tally(g.bins, 'label'), tally(g.bins, 'color'), tally(g.bins, 'note'),
    ]);
  }
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
