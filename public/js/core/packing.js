// Print planner: pack bin footprints onto build plates.
//
// Uses the MaxRects heuristic (best short-side fit) with first-fit over plates,
// tried with a few sort orders, keeping the result with the fewest plates.
// It is an estimate: a slicer's auto-arrange may do slightly better or worse.

import { binMm } from './geometry.js';

const EPS = 1e-6;

function intersects(a, b) {
  return a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS;
}

function contains(outer, inner) {
  return (
    inner.x >= outer.x - EPS &&
    inner.y >= outer.y - EPS &&
    inner.x + inner.w <= outer.x + outer.w + EPS &&
    inner.y + inner.h <= outer.y + outer.h + EPS
  );
}

class Sheet {
  constructor(w, h) {
    this.free = [{ x: 0, y: 0, w, h }];
    this.placed = [];
  }

  /** Best position for a w x h rectangle, or null when it does not fit. */
  find(w, h, allowRotate) {
    let best = null;
    const consider = (rw, rh, rotated) => {
      for (const f of this.free) {
        if (rw > f.w + EPS || rh > f.h + EPS) continue;
        const short = Math.min(f.w - rw, f.h - rh);
        const long = Math.max(f.w - rw, f.h - rh);
        if (!best || short < best.short - EPS || (Math.abs(short - best.short) <= EPS && long < best.long - EPS)) {
          best = { x: f.x, y: f.y, w: rw, h: rh, rotated, short, long };
        }
      }
    };
    consider(w, h, false);
    if (allowRotate && Math.abs(w - h) > EPS) consider(h, w, true);
    return best;
  }

  place(node, part) {
    const next = [];
    for (const f of this.free) {
      if (!intersects(f, node)) {
        next.push(f);
        continue;
      }
      // Split the free rectangle into the (up to four) strips around the node.
      if (node.x > f.x + EPS) next.push({ x: f.x, y: f.y, w: node.x - f.x, h: f.h });
      if (node.x + node.w < f.x + f.w - EPS) next.push({ x: node.x + node.w, y: f.y, w: f.x + f.w - node.x - node.w, h: f.h });
      if (node.y > f.y + EPS) next.push({ x: f.x, y: f.y, w: f.w, h: node.y - f.y });
      if (node.y + node.h < f.y + f.h - EPS) next.push({ x: f.x, y: node.y + node.h, w: f.w, h: f.y + f.h - node.y - node.h });
    }
    // Drop free rectangles that are fully inside another one.
    this.free = next.filter((a, i) => !next.some((b, j) => i !== j && contains(b, a) && (!contains(a, b) || j < i)));
    this.placed.push({ part, x: node.x, y: node.y, w: node.w, h: node.h, rotated: node.rotated });
  }
}

const area = (p) => p.w * p.d;
const longSide = (p) => Math.max(p.w, p.d);
const shortSide = (p) => Math.min(p.w, p.d);

const SORT_ORDERS = [
  (a, b) => area(b) - area(a) || longSide(b) - longSide(a),
  (a, b) => longSide(b) - longSide(a) || area(b) - area(a),
  (a, b) => shortSide(b) - shortSide(a) || area(b) - area(a),
  (a, b) => b.w + b.d - (a.w + a.d) || area(b) - area(a),
];

/** The printable area once the edge margin is taken off, in mm. */
export function usableArea(printer) {
  return { w: printer.bedWidth - 2 * printer.margin, d: printer.bedDepth - 2 * printer.margin };
}

/**
 * Pack parts ({w, d} in mm, plus anything else you attach) onto plates.
 * Returns { plates: [{ items: [{ part, x, y, w, d, rotated }] }], oversize: [part] }
 * with positions measured from the bed's corner.
 */
export function packParts(parts, printer, { allowRotate = true } = {}) {
  const usable = usableArea(printer);
  const gap = printer.spacing;
  const fits = (p) =>
    (p.w <= usable.w + EPS && p.d <= usable.d + EPS) ||
    (allowRotate && p.d <= usable.w + EPS && p.w <= usable.d + EPS);
  const oversize = parts.filter((p) => !fits(p));
  const packable = parts.filter(fits);
  if (usable.w <= 0 || usable.d <= 0) return { plates: [], oversize: parts };

  // Padding every part by the gap, and the sheet by one gap, keeps parts at
  // least `gap` apart while still letting them touch the usable area's edge.
  let best = null;
  for (const order of SORT_ORDERS) {
    const sheets = [];
    for (const part of [...packable].sort(order)) {
      const w = part.w + gap;
      const h = part.d + gap;
      let sheet = null;
      let node = null;
      for (const candidate of sheets) {
        node = candidate.find(w, h, allowRotate);
        if (node) {
          sheet = candidate;
          break;
        }
      }
      if (!node) {
        sheet = new Sheet(usable.w + gap, usable.d + gap);
        sheets.push(sheet);
        node = sheet.find(w, h, allowRotate);
      }
      sheet.place(node, part);
    }
    if (!best || sheets.length < best.length) best = sheets;
  }

  const plates = (best || []).map((sheet) => ({
    items: sheet.placed.map((p) => ({
      part: p.part,
      x: p.x + printer.margin,
      y: p.y + printer.margin,
      w: p.w - gap,
      d: p.h - gap,
      rotated: p.rotated,
    })),
  }));
  return { plates, oversize };
}

/**
 * Plan plates for a layout's bins. With printer.separateColors, bins of
 * different colours never share a plate.
 */
export function planPlates(bins, printer) {
  const parts = bins.map((bin) => ({ w: binMm(bin.w), d: binMm(bin.d), bin }));
  if (!printer.separateColors) return packParts(parts, printer);

  const byColor = new Map();
  for (const part of parts) {
    if (!byColor.has(part.bin.color)) byColor.set(part.bin.color, []);
    byColor.get(part.bin.color).push(part);
  }
  const result = { plates: [], oversize: [] };
  for (const group of byColor.values()) {
    const packed = packParts(group, printer);
    result.plates.push(...packed.plates);
    result.oversize.push(...packed.oversize);
  }
  return result;
}
