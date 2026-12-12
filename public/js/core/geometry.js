// Gridfinity geometry and layout rules. Pure functions, no DOM, so they can be
// unit-tested on their own (see public/tests/). The limits mirror server/schema.py.

export const PITCH_MM = 42; // one grid cell
export const HEIGHT_UNIT_MM = 7; // one height unit ("u")
export const BIN_GAP_MM = 0.5; // a W x D bin measures W*42 - 0.5 mm
export const MAX_GRID_CELLS = 40;
export const MAX_BIN_CELLS = 6;
export const MAX_HEIGHT_U = 40;

export const gridMm = (cells) => cells * PITCH_MM;
export const binMm = (cells) => cells * PITCH_MM - BIN_GAP_MM;
export const heightMm = (units) => units * HEIGHT_UNIT_MM;
export const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

/** Rectangles are {x, y, w, d} in cells; x runs across, y from back to front. */
export function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.d && b.y < a.y + a.d;
}

export function inBounds(grid, r) {
  return r.x >= 0 && r.y >= 0 && r.x + r.w <= grid.width && r.y + r.d <= grid.depth;
}

export function collides(bins, r, ignoreId = null) {
  return bins.some((b) => b.id !== ignoreId && overlaps(b, r));
}

/** True when `r` lies inside the grid and touches no bin other than `ignoreId`. */
export function canPlace(grid, bins, r, ignoreId = null) {
  return r.w >= 1 && r.d >= 1 && inBounds(grid, r) && !collides(bins, r, ignoreId);
}

export function cellStats(grid, bins) {
  const total = grid.width * grid.depth;
  const used = bins.reduce((sum, b) => sum + b.w * b.d, 0);
  return { total, used, empty: total - used };
}

export function isTooTall(grid, bin) {
  return grid.maxHeightU != null && bin.h > grid.maxHeightU;
}

/**
 * The free w x d spot closest to `near`, or null when nothing fits.
 * Ties prefer spots to the right of and in front of `near`.
 */
export function findFreeSpot(grid, bins, w, d, near = { x: 0, y: 0 }) {
  let best = null;
  let bestScore = Infinity;
  for (let y = 0; y + d <= grid.depth; y++) {
    for (let x = 0; x + w <= grid.width; x++) {
      const spot = { x, y, w, d };
      if (collides(bins, spot)) continue;
      const score = (x - near.x) ** 2 + (y - near.y) ** 2 + (x < near.x ? 0.01 : 0) + (y < near.y ? 0.02 : 0);
      if (score < bestScore) {
        best = spot;
        bestScore = score;
      }
    }
  }
  return best;
}

/**
 * Where `bin` ends up after a 90 degree turn, or null when no nearby position
 * fits. Keeps the top-left corner when possible, so rotating twice is a no-op.
 */
export function rotatedRect(grid, bins, bin) {
  const w = bin.d;
  const d = bin.w;
  const cx = bin.x + bin.w / 2;
  const cy = bin.y + bin.d / 2;
  const candidates = [
    { x: bin.x, y: bin.y },
    { x: Math.floor(cx - w / 2), y: Math.floor(cy - d / 2) },
    { x: Math.ceil(cx - w / 2), y: Math.ceil(cy - d / 2) },
    { x: bin.x + bin.w - w, y: bin.y },
    { x: bin.x, y: bin.y + bin.d - d },
    { x: bin.x + bin.w - w, y: bin.y + bin.d - d },
  ];
  for (const c of candidates) {
    const r = { x: c.x, y: c.y, w, d };
    if (canPlace(grid, bins, r, bin.id)) return r;
  }
  return null;
}

/** Baseplate pieces that `r` sits on. More than one means it crosses a seam. */
export function platesUnder(grid, r) {
  return (grid.baseplates || []).filter((p) => overlaps(p, r));
}

/** Problems with a set of baseplate pieces, plus how many cells they leave bare. */
export function checkBaseplates(grid, pieces) {
  const errors = [];
  const valid = [];
  pieces.forEach((p, i) => {
    const whole = [p.x, p.y, p.w, p.d].every(Number.isInteger);
    if (!whole || p.w < 1 || p.d < 1) errors.push(`Piece ${i + 1} needs whole numbers of at least 1`);
    else if (!inBounds(grid, p)) errors.push(`Piece ${i + 1} sticks out of the grid`);
    else valid.push({ ...p, index: i });
  });
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      if (overlaps(valid[i], valid[j])) errors.push(`Pieces ${valid[i].index + 1} and ${valid[j].index + 1} overlap`);
    }
  }
  const covered = valid.reduce((sum, p) => sum + p.w * p.d, 0);
  const uncovered = errors.length ? null : grid.width * grid.depth - covered;
  return { errors, uncovered };
}

// ---- label tabs -----------------------------------------------------------
//
// A bin can have a label tab on one of its walls. `tabWall` says which wall, in
// grid terms. `tab` says which end of that wall: 'left' or 'right' as seen with
// the tab wall on the far side, which is how bin files name it ("left-tab").
// On a wall one cell long the tab spans the whole wall either way.

export const TABS = ['none', 'left', 'right'];
export const TAB_WALLS = ['back', 'right', 'front', 'left']; // clockwise, seen from above
const TAB_DEPTH_MM = 10;
const TAB_INSET_MM = 2.6;

export const hasTab = (bin) => bin.tab === 'left' || bin.tab === 'right';

/** The wall a tab moves to when its bin is turned 90 degrees clockwise. */
export function nextWall(wall) {
  return TAB_WALLS[(Math.max(0, TAB_WALLS.indexOf(wall)) + 1) % TAB_WALLS.length];
}

/**
 * Where a bin's tab sits: { wall, along, start }, with `along` the wall's
 * length in cells and `start` the cell the tab occupies, counted from the
 * wall's left end (back / front walls) or back end (left / right walls).
 */
export function tabSpan(bin) {
  if (!hasTab(bin)) return null;
  const wall = TAB_WALLS.includes(bin.tabWall) ? bin.tabWall : 'back';
  const along = wall === 'back' || wall === 'front' ? bin.w : bin.d;
  // Facing the back wall, "left" is low x. Turning the bin clockwise carries
  // that end to: back end of the right wall, right end of the front wall,
  // front end of the left wall.
  const atStart = wall === 'back' || wall === 'right' ? bin.tab === 'left' : bin.tab === 'right';
  return { wall, along, start: atStart ? 0 : along - 1 };
}

/** The tab seen from above as { x, y, width, height } in mm from the grid's back-left corner. */
export function tabOutline(bin) {
  const span = tabSpan(bin);
  if (!span) return null;
  const from = span.start * PITCH_MM + TAB_INSET_MM;
  const length = PITCH_MM - 2 * TAB_INSET_MM;
  const x = bin.x * PITCH_MM;
  const y = bin.y * PITCH_MM;
  switch (span.wall) {
    case 'back': return { x: x + from, y: y + TAB_INSET_MM, width: length, height: TAB_DEPTH_MM };
    case 'front': return { x: x + from, y: y + bin.d * PITCH_MM - TAB_INSET_MM - TAB_DEPTH_MM, width: length, height: TAB_DEPTH_MM };
    case 'left': return { x: x + TAB_INSET_MM, y: y + from, width: TAB_DEPTH_MM, height: length };
    default: return { x: x + bin.w * PITCH_MM - TAB_INSET_MM - TAB_DEPTH_MM, y: y + from, width: TAB_DEPTH_MM, height: length };
  }
}

/** Short random id. Avoids crypto.randomUUID, which needs HTTPS or localhost. */
export function newId() {
  const bytes = new Uint8Array(6);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
