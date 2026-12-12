// The top-down SVG editor: draws the grid and bins, and turns pointer input
// into place / draw / move / resize actions.
//
// The SVG's user unit is 1 mm, so bins are drawn at their real size
// (a 1x1 is 41.5 mm on a 42 mm pitch). Text, handles and padding are sized in
// screen pixels through px(), so they stay readable on any grid size.

import { s, clear } from './dom.js';
import {
  PITCH_MM as P, BIN_GAP_MM as GAP, MAX_BIN_CELLS, canPlace, clamp, isTooTall, tabOutline,
} from './core/geometry.js';
import { inkFor, wrapLabel } from './core/text.js';
import { state, currentGrid, select, setTool, addBin, updateBin } from './state.js';

const PAD = { top: 40, right: 18, bottom: 28, left: 30 }; // px around the grid
const MAX_CELL_PX = 110; // stop small grids from filling the whole screen
const DRAG_THRESHOLD_PX = 4;
const HANDLES = {
  nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5],
  se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5],
};
const CURSORS = { nw: 'nwse', se: 'nwse', ne: 'nesw', sw: 'nesw', n: 'ns', s: 'ns', e: 'ew', w: 'ew' };

export function createEditor(host, { toast, onEditLabel }) {
  const svg = s('svg', { class: 'grid-svg', role: 'img', 'aria-label': 'Top-down view of the grid' });
  const defs = s('defs', null,
    s('pattern', { id: 'cell-pattern', width: P, height: P, patternUnits: 'userSpaceOnUse' },
      s('rect', { x: 1, y: 1, width: P - 2, height: P - 2, rx: 4, class: 'cell' })));
  // Bin text sits in its own layer above the baseplate seams, so a seam that
  // runs through the middle of a bin never hides its label.
  const layer = {
    grid: s('g'), bins: s('g'), plates: s('g', { class: 'baseplates' }),
    labels: s('g', { class: 'bin-labels' }), overlay: s('g'),
  };
  svg.append(defs, layer.grid, layer.bins, layer.plates, layer.labels, layer.overlay);
  host.append(svg);

  let scale = 1; // screen px per mm
  let drag = null; // the pointer interaction in progress
  let hover = null; // pointer position (in cells) while the place tool is armed
  let lastTap = { id: null, at: 0 };
  const coarse = window.matchMedia('(pointer: coarse)');
  const px = (n) => n / scale;

  // ---- geometry ----------------------------------------------------------

  function fit(grid) {
    const width = host.clientWidth;
    const height = host.clientHeight;
    if (!width || !height) return false;
    const gridW = grid.width * P;
    const gridH = grid.depth * P;
    scale = Math.min((width - PAD.left - PAD.right) / gridW, (height - PAD.top - PAD.bottom) / gridH, MAX_CELL_PX / P);
    scale = Math.max(scale, 0.05);
    const viewW = width / scale;
    const viewH = height / scale;
    const left = px(PAD.left) + (viewW - px(PAD.left + PAD.right) - gridW) / 2;
    const top = px(PAD.top) + (viewH - px(PAD.top + PAD.bottom) - gridH) / 2;
    svg.setAttribute('viewBox', `${-left} ${-top} ${viewW} ${viewH}`);
    return true;
  }

  /** Pointer position in (fractional) cells. */
  function toCell(event) {
    const matrix = svg.getScreenCTM();
    if (!matrix) return null;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    return { fx: point.x / P, fy: point.y / P };
  }

  const insideGrid = (grid, c) => c.fx >= 0 && c.fy >= 0 && c.fx < grid.width && c.fy < grid.depth;

  /** Where the armed palette size would land: centred on the pointer, kept in the grid. */
  function placeRect(grid, c) {
    const { w, d } = state.tool;
    return {
      x: clamp(Math.round(c.fx - w / 2), 0, Math.max(0, grid.width - w)),
      y: clamp(Math.round(c.fy - d / 2), 0, Math.max(0, grid.depth - d)),
      w, d,
    };
  }

  const frame = (r) => ({ x: r.x * P + GAP / 2, y: r.y * P + GAP / 2, width: r.w * P - GAP, height: r.d * P - GAP });

  // ---- drawing -----------------------------------------------------------

  function drawGrid(grid) {
    clear(layer.grid);
    const gridW = grid.width * P;
    const gridH = grid.depth * P;
    layer.grid.append(
      s('rect', { x: -px(3), y: -px(3), width: gridW + px(6), height: gridH + px(6), rx: px(7), class: 'grid-frame' }),
      s('rect', { x: 0, y: 0, width: gridW, height: gridH, fill: 'url(#cell-pattern)' }),
    );
    const cellPx = P * scale;
    const every = cellPx >= 20 ? 1 : cellPx >= 10 ? 2 : 5;
    const size = px(10.5);
    for (let c = 0; c < grid.width; c++) {
      if (c !== 0 && (c + 1) % every) continue;
      layer.grid.append(s('text', { x: (c + 0.5) * P, y: -px(11), class: 'ruler', 'font-size': size }, c + 1));
    }
    for (let r = 0; r < grid.depth; r++) {
      if (r !== 0 && (r + 1) % every) continue;
      layer.grid.append(s('text', { x: -px(14), y: (r + 0.5) * P, class: 'ruler', 'font-size': size }, r + 1));
    }
    layer.grid.append(
      s('text', { x: gridW / 2, y: -px(28), class: 'edge-label', 'font-size': px(10) }, 'BACK'),
      s('text', { x: gridW / 2, y: gridH + px(16), class: 'edge-label', 'font-size': px(10) }, 'FRONT'),
    );
  }

  function drawBin(grid, bin, rect, extraClass = '') {
    const f = frame(rect);
    const ink = inkFor(bin.color);
    const tooTall = isTooTall(grid, bin);
    const classes = ['bin', extraClass, bin.id === state.selectedId ? 'selected' : '', tooTall ? 'too-tall' : ''];
    const g = s('g', { class: classes.filter(Boolean).join(' '), 'data-bin-id': bin.id });
    const text = s('g', { class: extraClass });
    g.append(
      s('rect', { ...f, rx: 3.75, fill: bin.color, class: 'bin-body' }),
      s('rect', { x: f.x + 2.2, y: f.y + 2.2, width: f.width - 4.4, height: f.height - 4.4, rx: 2, stroke: ink, class: 'bin-rim' }),
    );

    // The label tab, as a strip along its wall. The text keeps clear of that wall.
    const room = { ...f };
    const tab = tabOutline({ ...bin, ...rect });
    if (tab) {
      g.append(s('rect', { ...tab, rx: 1.6, fill: ink, class: 'bin-tab' }));
      if (tab.width > tab.height) {
        room.height -= tab.height;
        if (tab.y < f.y + f.height / 2) room.y += tab.height;
      } else {
        room.width -= tab.width;
        if (tab.x < f.x + f.width / 2) room.x += tab.width;
      }
    }

    // Label (wrapped) with the size and height underneath.
    const wPx = room.width * scale;
    const dPx = room.height * scale;
    const metaSize = clamp(wPx / 5.5, 8, 11);
    const labelSize = clamp(wPx / 6.5, 9, 13);
    let meta = `${rect.w}×${rect.d} · ${bin.h}u`;
    if (meta.length * metaSize * 0.55 > wPx - 6) meta = `${bin.h}u`;
    const showMeta = wPx >= 18 && dPx >= 14;
    const maxLines = Math.floor((dPx - (showMeta ? metaSize * 1.4 : 0) - 8) / (labelSize * 1.2));
    const lines = bin.label ? wrapLabel(bin.label, Math.floor((wPx - 8) / (labelSize * 0.56)), maxLines) : [];
    const blockPx = lines.length * labelSize * 1.2 + (showMeta ? metaSize * 1.4 : 0);
    const cx = room.x + room.width / 2;
    let y = room.y + room.height / 2 - px(blockPx) / 2;
    for (const line of lines) {
      y += px(labelSize * 0.6);
      text.append(s('text', { x: cx, y, class: 'bin-label', fill: ink, 'font-size': px(labelSize) }, line));
      y += px(labelSize * 0.6);
    }
    if (showMeta) {
      y += px(metaSize * 0.7);
      text.append(s('text', { x: cx, y, class: 'bin-meta', fill: ink, 'font-size': px(metaSize) }, meta));
    }
    if (tooTall) {
      const r = px(8);
      text.append(
        s('circle', { cx: f.x + f.width - r - px(2), cy: f.y + r + px(2), r, class: 'warn-badge' }),
        s('text', { x: f.x + f.width - r - px(2), y: f.y + r + px(2.5), class: 'warn-mark', 'font-size': px(10) }, '!'),
      );
      g.append(s('title', null, `${bin.h}u is taller than this grid's ${grid.maxHeightU}u limit`));
    }
    return { body: g, text };
  }

  function drawBins(grid) {
    clear(layer.bins);
    clear(layer.labels);
    let lifted = null;
    for (const bin of state.bins) {
      if (drag && drag.id === bin.id && drag.moved) {
        layer.bins.append(s('rect', { ...frame(bin), rx: 3.75, class: 'bin-origin' }));
        lifted = drawBin(grid, bin, drag.rect, drag.valid ? 'dragging' : 'dragging invalid');
      } else {
        const drawn = drawBin(grid, bin, bin);
        layer.bins.append(drawn.body);
        layer.labels.append(drawn.text);
      }
    }
    if (lifted) {
      layer.bins.append(lifted.body); // on top of everything else
      layer.labels.append(lifted.text);
    }
  }

  function drawPlates(grid) {
    clear(layer.plates);
    if (!state.showBaseplates) return;
    for (const piece of grid.baseplates || []) {
      const box = { x: piece.x * P, y: piece.y * P, width: piece.w * P, height: piece.d * P };
      layer.plates.append(s('rect', { ...box, class: 'plate-halo' }), s('rect', { ...box, class: 'plate-line' }));
    }
  }

  function drawGhost(rect, valid) {
    const f = frame(rect);
    layer.overlay.append(
      s('rect', { ...f, rx: 3.75, class: valid ? 'ghost' : 'ghost invalid' }),
      s('text', { x: f.x + f.width / 2, y: f.y + f.height / 2, class: 'ghost-label', 'font-size': px(12) }, `${rect.w}×${rect.d}`),
    );
  }

  function drawOverlay(grid) {
    clear(layer.overlay);
    if (drag?.type === 'draw' && drag.moved) {
      drawGhost(drag.rect, drag.valid);
    } else if (!drag && state.tool.type === 'place' && hover && insideGrid(grid, hover)) {
      const rect = placeRect(grid, hover);
      drawGhost(rect, canPlace(grid, state.bins, rect));
    }

    const bin = state.bins.find((b) => b.id === state.selectedId);
    if (!bin) return;
    const active = drag && drag.id === bin.id && drag.moved;
    const rect = active ? drag.rect : bin;
    const f = frame(rect);
    // A light halo under the outline keeps it visible on any bin colour.
    layer.overlay.append(
      s('rect', { ...f, rx: 3.75, class: 'selection-halo' }),
      s('rect', { ...f, rx: 3.75, class: active && !drag.valid ? 'selection invalid' : 'selection' }),
    );
    if (drag && drag.type !== 'resize') return;

    const hit = px(coarse.matches ? 17 : 10);
    const dot = px(coarse.matches ? 6.5 : 4.5);
    for (const [name, [ux, uy]] of Object.entries(HANDLES)) {
      if ((name === 'n' || name === 's') && rect.w < 2) continue; // corners are enough on a 1-wide side
      if ((name === 'e' || name === 'w') && rect.d < 2) continue;
      const cx = f.x + ux * f.width;
      const cy = f.y + uy * f.height;
      layer.overlay.append(s('g', { class: 'handle', 'data-handle': name, style: `cursor:${CURSORS[name]}-resize` },
        s('circle', { cx, cy, r: hit, class: 'handle-hit' }),
        s('rect', { x: cx - dot, y: cy - dot, width: dot * 2, height: dot * 2, rx: px(2), class: 'handle-dot' })));
    }
  }

  function render() {
    const grid = currentGrid();
    if (!grid || !fit(grid)) return;
    if (drag && drag.id && !state.bins.some((b) => b.id === drag.id)) drag = null; // bin vanished (undo)
    svg.classList.toggle('placing', state.tool.type === 'place');
    drawGrid(grid);
    drawBins(grid);
    drawPlates(grid);
    drawOverlay(grid);
  }

  // ---- pointer input -----------------------------------------------------

  function onDown(event) {
    if (drag || (event.pointerType === 'mouse' && event.button !== 0)) return;
    const grid = currentGrid();
    const c = grid && toCell(event);
    if (!c) return;
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); // leave text fields

    const start = { pointerId: event.pointerId, sx: event.clientX, sy: event.clientY, moved: false, valid: true };
    const handle = event.target.closest?.('[data-handle]');
    const binEl = event.target.closest?.('[data-bin-id]');
    const selected = state.bins.find((b) => b.id === state.selectedId);

    if (handle && selected) {
      drag = { ...start, type: 'resize', id: selected.id, handle: handle.dataset.handle, origin: selected, rect: { ...selected } };
    } else if (binEl) {
      const bin = state.bins.find((b) => b.id === binEl.dataset.binId);
      if (!bin) return;
      if (state.tool.type === 'place') setTool({ type: 'select' }); // clicking a bin always selects it
      select(bin.id);
      drag = { ...start, type: 'move', id: bin.id, origin: bin, rect: { ...bin }, grabX: c.fx - bin.x, grabY: c.fy - bin.y };
    } else if (state.tool.type === 'place') {
      if (!insideGrid(grid, c)) return;
      if (!addBin(placeRect(grid, c))) toast("That doesn't fit there");
      return;
    } else if (insideGrid(grid, c)) {
      const cell = { x: Math.floor(c.fx), y: Math.floor(c.fy) };
      drag = { ...start, type: 'draw', id: null, cell, rect: { ...cell, w: 1, d: 1 } };
    } else {
      select(null);
      return;
    }
    try {
      svg.setPointerCapture(event.pointerId); // keep receiving the drag outside the SVG
    } catch {
      // The pointer is already gone (a very quick tap): the drag just ends on pointerup.
    }
  }

  function onMove(event) {
    const grid = currentGrid();
    const c = grid && toCell(event);
    if (!c) return;
    if (!drag) {
      if (state.tool.type === 'place' && event.pointerType !== 'touch') {
        hover = c;
        drawOverlay(grid);
      }
      return;
    }
    if (event.pointerId !== drag.pointerId) return;
    if (!drag.moved) {
      if (Math.hypot(event.clientX - drag.sx, event.clientY - drag.sy) < DRAG_THRESHOLD_PX) return;
      drag.moved = true;
    }

    const o = drag.origin;
    if (drag.type === 'move') {
      drag.rect = {
        x: clamp(Math.round(c.fx - drag.grabX), 0, grid.width - o.w),
        y: clamp(Math.round(c.fy - drag.grabY), 0, grid.depth - o.d),
        w: o.w, d: o.d,
      };
    } else if (drag.type === 'resize') {
      // Each handle moves one or two edges to the nearest grid line.
      let left = o.x, right = o.x + o.w, top = o.y, bottom = o.y + o.d;
      const gx = Math.round(c.fx);
      const gy = Math.round(c.fy);
      if (drag.handle.includes('w')) left = clamp(gx, Math.max(0, right - MAX_BIN_CELLS), right - 1);
      if (drag.handle.includes('e')) right = clamp(gx, left + 1, Math.min(grid.width, left + MAX_BIN_CELLS));
      if (drag.handle.includes('n')) top = clamp(gy, Math.max(0, bottom - MAX_BIN_CELLS), bottom - 1);
      if (drag.handle.includes('s')) bottom = clamp(gy, top + 1, Math.min(grid.depth, top + MAX_BIN_CELLS));
      drag.rect = { x: left, y: top, w: right - left, d: bottom - top };
    } else {
      // Drawing: a rectangle from the first cell to the one under the pointer.
      const cx = clamp(Math.floor(c.fx), 0, grid.width - 1);
      const cy = clamp(Math.floor(c.fy), 0, grid.depth - 1);
      const w = Math.min(Math.abs(cx - drag.cell.x) + 1, MAX_BIN_CELLS);
      const d = Math.min(Math.abs(cy - drag.cell.y) + 1, MAX_BIN_CELLS);
      drag.rect = {
        x: cx >= drag.cell.x ? drag.cell.x : drag.cell.x - w + 1,
        y: cy >= drag.cell.y ? drag.cell.y : drag.cell.y - d + 1,
        w, d,
      };
    }
    drag.valid = canPlace(grid, state.bins, drag.rect, drag.id);
    drawBins(grid);
    drawOverlay(grid);
  }

  function onUp(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const done = drag;
    drag = null;
    if (svg.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId);

    if (done.type === 'draw') {
      if (!done.moved) select(null);
      else if (!done.valid || !addBin(done.rect)) toast('Bins cannot overlap');
    } else if (done.moved) {
      const o = done.origin;
      const r = done.rect;
      const changed = r.x !== o.x || r.y !== o.y || r.w !== o.w || r.d !== o.d;
      if (changed && (!done.valid || !updateBin(done.id, r))) toast('Bins cannot overlap');
    } else if (done.type === 'move') {
      // A second tap on the same bin jumps to its label.
      const now = Date.now();
      if (lastTap.id === done.id && now - lastTap.at < 400) onEditLabel?.();
      lastTap = { id: done.id, at: now };
    }
    render();
  }

  svg.addEventListener('pointerdown', onDown);
  svg.addEventListener('pointermove', onMove);
  svg.addEventListener('pointerup', onUp);
  svg.addEventListener('pointercancel', () => cancel());
  svg.addEventListener('pointerleave', () => {
    if (!hover) return;
    hover = null;
    render();
  });
  svg.addEventListener('contextmenu', (event) => event.preventDefault());
  new ResizeObserver(() => render()).observe(host);

  /** Abandon the drag in progress. Returns true if there was one. */
  function cancel() {
    if (!drag) return false;
    drag = null;
    render();
    return true;
  }

  return { render, cancel };
}
