// Modal dialogs: layouts, grid presets (with the baseplate editor), prompts.

import { clear, h, icon, s, toast } from './dom.js';
import {
  MAX_GRID_CELLS, MAX_HEIGHT_U, PITCH_MM, checkBaseplates, gridMm, heightMm, overlaps, tabOutline,
} from './core/geometry.js';
import { groupBins, modelFor, tabText } from './core/printlist.js';
import { REFERENCE, referenceFor, referenceProfiles } from './core/reference.js';
import { inkFor } from './core/text.js';
import {
  state, createLayout, deleteLayout, deletePreset, duplicateLayout, openLayout,
  refreshLayouts, renameLayout, savePreset, transformGrid, addModelFiles, refreshModels, subscribe,
} from './state.js';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const report = (error) => toast(error.message || 'Something went wrong', { type: 'error', duration: 6000 });

export function gridSummary(grid) {
  const parts = [`${grid.width} × ${grid.depth} cells`, `${gridMm(grid.width)} × ${gridMm(grid.depth)} mm`];
  if (grid.maxHeightU) parts.push(`max ${grid.maxHeightU}u`);
  return parts.join(' · ');
}

function timeAgo(iso) {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return '';
  const minutes = Math.round((Date.now() - then) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h ago`;
  return new Date(then).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

// ---- building blocks ------------------------------------------------------

function modal({ title, body, footer, wide = false }) {
  const dialog = h('dialog', { class: wide ? 'modal wide' : 'modal' });
  dialog.append(
    h('header', { class: 'modal-head' },
      h('h2', null, title),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', onClick: () => dialog.close() }, icon('close'))),
    h('div', { class: 'modal-body' }, body),
    footer ? h('footer', { class: 'modal-foot' }, footer) : null,
  );
  // Close when the backdrop is clicked, but not when a drag merely ends there.
  let downOnBackdrop = false;
  dialog.addEventListener('pointerdown', (event) => {
    downOnBackdrop = event.target === dialog;
  });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog && downOnBackdrop) dialog.close();
  });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

const iconButton = (name, label, onClick) =>
  h('button', { type: 'button', class: 'icon-btn', title: label, 'aria-label': label, onClick }, icon(name, 16));

/** Ask the user to pick one of a few options. Resolves to the value, or null if dismissed. */
export function choose({ title, message, options }) {
  return new Promise((resolve) => {
    let result = null;
    const buttons = options.map((option) => h('button', {
      type: 'button', class: `btn ${option.style || ''}`,
      onClick: () => {
        result = option.value;
        dialog.close();
      },
    }, option.label));
    const dialog = modal({ title, body: h('p', null, message), footer: buttons });
    dialog.addEventListener('close', () => resolve(result));
    buttons[buttons.length - 1].focus();
  });
}

export const confirm = ({ title, message, action = 'OK', danger = false }) =>
  choose({
    title, message,
    options: [{ label: 'Cancel', value: false }, { label: action, value: true, style: danger ? 'danger solid' : 'primary' }],
  }).then(Boolean);

function prompt({ title, label, value, action = 'Save' }) {
  return new Promise((resolve) => {
    let result = null;
    const input = h('input', { type: 'text', value, maxlength: 80, required: true, autocomplete: 'off' });
    const form = h('form', {
      onSubmit: (event) => {
        event.preventDefault();
        if (!input.value.trim()) return;
        result = input.value.trim();
        dialog.close();
      },
    }, h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), input));
    const dialog = modal({
      title, body: form,
      footer: [
        h('button', { type: 'button', class: 'btn', onClick: () => dialog.close() }, 'Cancel'),
        h('button', { type: 'button', class: 'btn primary', onClick: () => form.requestSubmit() }, action),
      ],
    });
    dialog.addEventListener('close', () => resolve(result));
    input.focus();
    input.select();
  });
}

// ---- layouts --------------------------------------------------------------

export function openLayoutsDialog({ onImport }) {
  const list = h('div', { class: 'item-list' });
  const dialog = modal({
    title: 'Layouts', wide: true, body: list,
    footer: [
      h('button', { type: 'button', class: 'btn', onClick: () => { dialog.close(); onImport(); } }, 'Import JSON…'),
      h('button', { type: 'button', class: 'btn primary', onClick: () => { dialog.close(); openNewLayoutDialog(); } }, 'New layout'),
    ],
  });

  const act = (fn) => async () => {
    try {
      await fn();
      draw();
    } catch (error) {
      report(error);
    }
  };

  function draw() {
    clear(list);
    if (!state.layouts.length) {
      list.append(h('p', { class: 'hint' }, 'No layouts yet. Create one to get started.'));
      return;
    }
    for (const layout of state.layouts) {
      const grid = state.presets.find((p) => p.id === layout.presetId);
      const current = state.layout?.id === layout.id;
      list.append(h('div', { class: current ? 'item current' : 'item' },
        h('button', {
          type: 'button', class: 'item-main',
          onClick: act(async () => {
            await openLayout(layout.id);
            dialog.close();
          }),
        },
        h('strong', null, layout.name, current ? h('span', { class: 'tag' }, 'open') : null),
        h('span', { class: 'item-meta' },
          `${grid ? grid.name : 'Unknown grid'} · ${plural(layout.binCount, 'bin')} · saved ${timeAgo(layout.updatedAt)}`)),
        iconButton('edit', `Rename ${layout.name}`, act(async () => {
          const name = await prompt({ title: 'Rename layout', label: 'Name', value: layout.name });
          if (name && name !== layout.name) await renameLayout(layout.id, name);
        })),
        iconButton('copy', `Duplicate ${layout.name}`, act(async () => {
          const copy = await duplicateLayout(layout.id);
          toast(`Created "${copy.name}"`);
        })),
        iconButton('trash', `Delete ${layout.name}`, act(async () => {
          const sure = await confirm({
            title: 'Delete layout?', action: 'Delete', danger: true,
            message: `"${layout.name}" and its ${plural(layout.binCount, 'bin')} will be removed from the server. This cannot be undone.`,
          });
          if (sure) await deleteLayout(layout.id);
        }))));
    }
  }

  draw();
  refreshLayouts().then(draw).catch(report);
}

export function openNewLayoutDialog() {
  const nameInput = h('input', { type: 'text', maxlength: 80, required: true, autocomplete: 'off', value: `Layout ${state.layouts.length + 1}` });
  const gridSelect = h('select', { required: true });
  const gridInfo = h('p', { class: 'readout' });
  const error = h('p', { class: 'notice warn', hidden: true });

  function fillGrids(selectedId) {
    clear(gridSelect);
    for (const preset of state.presets) {
      gridSelect.append(h('option', { value: preset.id, selected: preset.id === selectedId }, preset.name));
    }
    showInfo();
  }
  function showInfo() {
    const grid = state.presets.find((p) => p.id === gridSelect.value);
    gridInfo.textContent = grid ? gridSummary(grid) : 'Create a grid first.';
  }
  gridSelect.addEventListener('change', showInfo);

  const form = h('form', {
    onSubmit: async (event) => {
      event.preventDefault();
      error.hidden = true;
      try {
        await createLayout(nameInput.value.trim(), gridSelect.value);
        dialog.close();
      } catch (problem) {
        error.textContent = problem.message;
        error.hidden = false;
      }
    },
  },
  h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Layout name'), nameInput),
  h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Grid'), gridSelect),
  gridInfo,
  h('button', {
    type: 'button', class: 'btn small',
    onClick: () => openGridForm(null, { onSaved: (preset) => fillGrids(preset.id) }),
  }, 'New grid…'),
  error);

  const dialog = modal({
    title: 'New layout', body: form,
    footer: [
      h('button', { type: 'button', class: 'btn', onClick: () => dialog.close() }, 'Cancel'),
      h('button', { type: 'button', class: 'btn primary', onClick: () => form.requestSubmit() }, 'Create layout'),
    ],
  });
  fillGrids(state.layout?.presetId || state.presets[0]?.id);
  nameInput.focus();
  nameInput.select();
}

// ---- grid presets ---------------------------------------------------------

export function openGridsDialog() {
  const list = h('div', { class: 'item-list' });
  const dialog = modal({
    title: 'Grid presets', wide: true, body: list,
    footer: [h('button', { type: 'button', class: 'btn primary', onClick: () => openGridForm(null, { onSaved: draw }) }, 'New grid')],
  });

  function draw() {
    if (!dialog.isConnected) return;
    clear(list);
    if (!state.presets.length) list.append(h('p', { class: 'hint' }, 'No grids yet.'));
    for (const preset of state.presets) {
      const users = state.layouts.filter((l) => l.presetId === preset.id).length;
      const pieces = preset.baseplates?.length || 0;
      list.append(h('div', { class: 'item' },
        h('button', { type: 'button', class: 'item-main', onClick: () => openGridForm(preset, { onSaved: draw }) },
          h('strong', null, preset.name),
          h('span', { class: 'item-meta' },
            `${gridSummary(preset)} · ${pieces ? plural(pieces, 'baseplate piece') : 'no baseplate pieces'} · ` +
            `${users ? `used by ${plural(users, 'layout')}` : 'not used'}`)),
        iconButton('edit', `Edit ${preset.name}`, () => openGridForm(preset, { onSaved: draw })),
        iconButton('copy', `Duplicate ${preset.name}`, () =>
          openGridForm({ ...preset, id: null, name: `${preset.name} copy`.slice(0, 80) }, { onSaved: draw })),
        iconButton('trash', `Delete ${preset.name}`, async () => {
          try {
            if (users) throw new Error(`"${preset.name}" is used by ${plural(users, 'layout')}. Delete those first.`);
            const sure = await confirm({ title: 'Delete grid?', message: `Remove the grid preset "${preset.name}"?`, action: 'Delete', danger: true });
            if (!sure) return;
            await deletePreset(preset.id);
            draw();
          } catch (error) {
            report(error);
          }
        })));
    }
  }

  draw();
  refreshLayouts().then(draw).catch(report);
}

/** The largest uncovered rectangle that starts at the first uncovered cell. */
function suggestPiece(draft) {
  const covered = (x, y) => draft.baseplates.some((p) => overlaps(p, { x, y, w: 1, d: 1 }));
  for (let y = 0; y < draft.depth; y++) {
    for (let x = 0; x < draft.width; x++) {
      if (covered(x, y)) continue;
      let w = 1;
      while (x + w < draft.width && !covered(x + w, y)) w++;
      let d = 1;
      const rowFree = (row) => {
        for (let i = 0; i < w; i++) if (covered(x + i, row)) return false;
        return true;
      };
      while (y + d < draft.depth && rowFree(y + d)) d++;
      return { x, y, w, d };
    }
  }
  return null;
}

const PIECE_TINTS = ['#4f8ef7', '#f08c3a', '#57b05b', '#d667a5', '#e2b93b', '#34b3a0', '#9274e0', '#e5604f'];

/** Create (preset = null or without id) or edit a grid preset. */
export function openGridForm(preset, { onSaved } = {}) {
  const editing = Boolean(preset?.id);
  const draft = {
    name: preset?.name || '',
    width: preset?.width || 7,
    depth: preset?.depth || 7,
    maxHeightU: preset?.maxHeightU ?? null,
    baseplates: (preset?.baseplates || []).map((p) => ({ ...p })),
  };
  const users = editing ? state.layouts.filter((l) => l.presetId === preset.id).length : 0;

  const numberInput = (value, min, max, onInput, label) => {
    const input = h('input', { type: 'number', min, max, step: 1, value: value ?? '', inputmode: 'numeric', 'aria-label': label });
    input.addEventListener('input', () => onInput(input.value === '' ? null : Number(input.value)));
    return input;
  };

  const nameInput = h('input', { type: 'text', maxlength: 80, value: draft.name, placeholder: 'e.g. Workbench drawer', autocomplete: 'off' });
  nameInput.addEventListener('input', () => {
    draft.name = nameInput.value;
    refresh();
  });
  const widthInput = numberInput(draft.width, 1, MAX_GRID_CELLS, (v) => { draft.width = v; refresh(); }, 'Width in cells');
  const depthInput = numberInput(draft.depth, 1, MAX_GRID_CELLS, (v) => { draft.depth = v; refresh(); }, 'Depth in cells');
  const heightInput = numberInput(draft.maxHeightU, 1, MAX_HEIGHT_U, (v) => { draft.maxHeightU = v; refresh(); }, 'Max bin height in units');
  heightInput.placeholder = 'none';

  const sizeReadout = h('p', { class: 'readout' });
  const pieceRows = h('div', { class: 'piece-rows' });
  const preview = s('svg', { class: 'piece-preview' });
  const status = h('p', { class: 'hint' });
  const problems = h('p', { class: 'notice warn', hidden: true });
  const saveButton = h('button', { type: 'button', class: 'btn primary', onClick: save }, editing ? 'Save grid' : 'Create grid');

  const validSize = () =>
    [draft.width, draft.depth].every((v) => Number.isInteger(v) && v >= 1 && v <= MAX_GRID_CELLS) &&
    (draft.maxHeightU === null || (Number.isInteger(draft.maxHeightU) && draft.maxHeightU >= 1 && draft.maxHeightU <= MAX_HEIGHT_U));

  function drawPieceRows() {
    clear(pieceRows);
    if (!draft.baseplates.length) return;
    pieceRows.append(h('div', { class: 'piece-row head' },
      h('span', null, '#'), h('span', null, 'Column'), h('span', null, 'Row'), h('span', null, 'Width'), h('span', null, 'Depth'), h('span')));
    draft.baseplates.forEach((piece, index) => {
      const field = (key, offset, min, label) => numberInput(piece[key] + offset, min, MAX_GRID_CELLS, (v) => {
        piece[key] = v === null ? NaN : v - offset;
        refresh();
      }, `Piece ${index + 1} ${label}`);
      pieceRows.append(h('div', { class: 'piece-row' },
        h('span', { class: 'piece-tag', style: `--c:${PIECE_TINTS[index % PIECE_TINTS.length]}` }, index + 1),
        field('x', 1, 1, 'column'), field('y', 1, 1, 'row'), field('w', 0, 1, 'width'), field('d', 0, 1, 'depth'),
        iconButton('close', `Remove piece ${index + 1}`, () => {
          draft.baseplates.splice(index, 1);
          drawPieceRows();
          refresh();
        })));
    });
  }

  function refresh() {
    const sizeOk = validSize();
    sizeReadout.textContent = sizeOk
      ? `${gridMm(draft.width)} × ${gridMm(draft.depth)} mm` +
        (draft.maxHeightU ? ` · bins up to ${draft.maxHeightU}u (${heightMm(draft.maxHeightU)} mm)` : ' · no height limit')
      : `Width and depth must be whole numbers from 1 to ${MAX_GRID_CELLS}; max height 1 to ${MAX_HEIGHT_U}u or empty.`;

    const errors = [];
    if (!draft.name.trim()) errors.push('Give the grid a name.');
    let check = { errors: [], uncovered: null };
    if (sizeOk) check = checkBaseplates(draft, draft.baseplates);
    else errors.push('Fix the grid size.');
    errors.push(...check.errors);

    // Preview: the grid in cells, with each piece tinted and labelled.
    clear(preview);
    if (sizeOk) {
      preview.setAttribute('viewBox', `-0.1 -0.1 ${draft.width + 0.2} ${draft.depth + 0.2}`);
      preview.style.aspectRatio = `${draft.width} / ${draft.depth}`;
      for (let y = 0; y < draft.depth; y++) {
        for (let x = 0; x < draft.width; x++) {
          preview.append(s('rect', { x: x + 0.05, y: y + 0.05, width: 0.9, height: 0.9, rx: 0.1, class: 'cell' }));
        }
      }
      draft.baseplates.forEach((piece, index) => {
        if (![piece.x, piece.y, piece.w, piece.d].every(Number.isInteger) || piece.w < 1 || piece.d < 1) return;
        const tint = PIECE_TINTS[index % PIECE_TINTS.length];
        preview.append(
          s('rect', { x: piece.x + 0.04, y: piece.y + 0.04, width: piece.w - 0.08, height: piece.d - 0.08, rx: 0.12, fill: tint, stroke: tint, class: 'piece' }),
          s('text', { x: piece.x + piece.w / 2, y: piece.y + piece.d / 2, class: 'piece-label', 'font-size': Math.min(Math.max(0.62, draft.width / 12), piece.w / 4, piece.d / 1.6) },
            `${index + 1}: ${piece.w}×${piece.d}`));
      });
    }

    if (!draft.baseplates.length) status.textContent = 'No pieces: the grid is drawn as one plate with no seams.';
    else if (check.uncovered === null) status.textContent = '';
    else if (check.uncovered === 0) status.textContent = `${plural(draft.baseplates.length, 'piece')} cover all ${draft.width * draft.depth} cells.`;
    else status.textContent = `${plural(draft.baseplates.length, 'piece')}; ${plural(check.uncovered, 'cell')} not covered yet.`;

    problems.hidden = errors.length === 0;
    problems.textContent = errors.join(' ');
    saveButton.disabled = errors.length > 0;
  }

  async function save() {
    try {
      const saved = await savePreset(editing ? preset.id : null, {
        name: draft.name.trim(), width: draft.width, depth: draft.depth,
        maxHeightU: draft.maxHeightU, baseplates: draft.baseplates,
      });
      dialog.close();
      onSaved?.(saved);
    } catch (error) {
      problems.hidden = false;
      problems.textContent = error.message;
    }
  }

  const body = h('div', { class: 'grid-form' },
    h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Name'), nameInput),
    h('div', { class: 'field-trio' },
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Width (cells)'), widthInput),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Depth (cells)'), depthInput),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Max bin height (u)'), heightInput)),
    sizeReadout,
    users ? h('p', { class: 'hint' }, `Used by ${plural(users, 'layout')}. Changes apply to all of them.`) : null,
    h('h3', null, 'Baseplate pieces'),
    h('p', { class: 'hint' }, 'Optional. List the separate baseplates that make up this grid to see their seams under the bins. Column 1, row 1 is the back-left corner.'),
    h('div', { class: 'piece-editor' },
      h('div', { class: 'piece-list' },
        pieceRows,
        h('div', { class: 'button-row' },
          h('button', {
            type: 'button', class: 'btn small',
            onClick: () => {
              if (!validSize()) return;
              const piece = suggestPiece(draft);
              if (!piece) {
                toast('Every cell already has a piece');
                return;
              }
              draft.baseplates.push(piece);
              drawPieceRows();
              refresh();
            },
          }, 'Add piece'),
          h('button', {
            type: 'button', class: 'btn small',
            onClick: () => {
              draft.baseplates = [];
              drawPieceRows();
              refresh();
            },
          }, 'Clear')),
        status),
      preview),
    problems);

  const dialog = modal({
    title: editing ? 'Edit grid' : 'New grid', wide: true, body,
    footer: [
      editing ? h('button', {
        type: 'button', class: 'btn left',
        onClick: () => {
          dialog.close();
          openTurnGridDialog(preset.id, { onChange: onSaved });
        },
      }, 'Rotate or flip…') : null,
      h('button', { type: 'button', class: 'btn', onClick: () => dialog.close() }, 'Cancel'),
      saveButton,
    ],
  });
  drawPieceRows();
  refresh();
  if (!editing) nameInput.focus();
}

// ---- rotate or flip a whole grid ------------------------------------------

const TURNS = [['rotate-ccw', 'Turn 90° left'], ['rotate-180', 'Turn 180°'], ['rotate-cw', 'Turn 90° right']];
const FLIPS = [['flip-front-back', 'Flip front ↔ back'], ['flip-left-right', 'Flip left ↔ right']];

/** A small top-down picture of a grid: cells, bins with their tabs, baseplate seams. */
function drawGridPreview(svg, grid, bins) {
  clear(svg);
  const width = grid.width * PITCH_MM;
  const depth = grid.depth * PITCH_MM;
  const pad = Math.max(width, depth) * 0.1;
  svg.setAttribute('viewBox', `${-pad / 2} ${-pad} ${width + pad} ${depth + 2 * pad}`);
  svg.append(s('rect', { x: 0, y: 0, width, height: depth, class: 'pv-grid' }));
  for (let c = 1; c < grid.width; c++) svg.append(s('line', { x1: c * PITCH_MM, y1: 0, x2: c * PITCH_MM, y2: depth, class: 'pv-line' }));
  for (let r = 1; r < grid.depth; r++) svg.append(s('line', { x1: 0, y1: r * PITCH_MM, x2: width, y2: r * PITCH_MM, class: 'pv-line' }));
  for (const bin of bins) {
    svg.append(s('rect', {
      x: bin.x * PITCH_MM + 1, y: bin.y * PITCH_MM + 1, width: bin.w * PITCH_MM - 2, height: bin.d * PITCH_MM - 2,
      rx: 4, fill: bin.color, class: 'pv-bin',
    }));
    const tab = tabOutline(bin);
    if (tab) svg.append(s('rect', { ...tab, rx: 1.6, fill: inkFor(bin.color), class: 'pv-tab' }));
  }
  for (const piece of grid.baseplates || []) {
    svg.append(s('rect', {
      x: piece.x * PITCH_MM, y: piece.y * PITCH_MM, width: piece.w * PITCH_MM, height: piece.d * PITCH_MM, class: 'pv-plate',
    }));
  }
  svg.append(
    s('text', { x: width / 2, y: -pad / 2, 'font-size': pad * 0.5, class: 'pv-label' }, 'BACK'),
    s('text', { x: width / 2, y: depth + pad / 2, 'font-size': pad * 0.5, class: 'pv-label' }, 'FRONT'),
  );
}

/**
 * Turn or mirror a grid with everything on it. Each button applies at once,
 * on the server, to every layout that uses the grid.
 */
export function openTurnGridDialog(presetId, { onChange } = {}) {
  const preview = s('svg', { class: 'turn-preview' });
  const info = h('p', { class: 'hint' });
  const problem = h('p', { class: 'notice warn', hidden: true });
  const buttons = [];
  const button = ([op, label]) => {
    const el = h('button', { type: 'button', class: 'btn', onClick: () => apply(op) }, label);
    buttons.push(el);
    return el;
  };

  function draw() {
    const grid = state.presets.find((p) => p.id === presetId);
    if (!grid) return;
    const users = state.layouts.filter((l) => l.presetId === presetId).length;
    const scope = users === 1 ? 'the bins of the 1 layout' : `the bins of all ${users} layouts`;
    info.textContent = users
      ? `Moves everything together: “${grid.name}”, its baseplate pieces and ${scope} that use it.`
      : `Moves “${grid.name}” and its baseplate pieces. No layout uses it yet.`;
    drawGridPreview(preview, grid, state.layout?.presetId === presetId ? state.bins : []);
  }

  async function apply(op) {
    for (const el of buttons) el.disabled = true;
    problem.hidden = true;
    try {
      await transformGrid(presetId, op);
      draw();
      onChange?.();
    } catch (error) {
      problem.textContent = error.message;
      problem.hidden = false;
    } finally {
      for (const el of buttons) el.disabled = false;
    }
  }

  const dialog = modal({
    title: 'Rotate or flip grid',
    body: h('div', { class: 'turn-grid' },
      info,
      preview,
      h('div', { class: 'button-row center' }, TURNS.map(button)),
      h('div', { class: 'button-row center' }, FLIPS.map(button)),
      h('p', { class: 'hint' }, 'Each button applies right away. Pressing it again, or its opposite, puts things back.'),
      problem),
    footer: h('button', { type: 'button', class: 'btn primary', onClick: () => dialog.close() }, 'Done'),
  });
  draw();
}

// ---- bin files (3MF library) ----------------------------------------------

/**
 * The 3MF print profiles the server can build plates from: what this layout
 * needs, what is there, and a way to add more.
 */
export function openBinFilesDialog() {
  const needed = h('div', { class: 'item-list' });
  const library = h('p', { class: 'hint' });
  const absent = h('details', { class: 'absent' });
  const progress = h('p', { class: 'readout' });
  const picker = h('input', { type: 'file', accept: '.3mf', multiple: true, hidden: true });
  picker.addEventListener('change', async () => {
    const files = [...picker.files];
    picker.value = '';
    if (!files.length) return;
    const results = await addModelFiles(files, (i, n, name) => {
      progress.textContent = `Reading ${i} of ${n}: ${name}`;
    });
    const failed = results.filter((r) => r.error);
    progress.textContent = `Added ${results.length - failed.length} of ${plural(results.length, 'file')}. ${failed.map((f) => f.error).join(' ')}`;
  });

  function draw() {
    // One row per part (footprint and tab), with the heights this layout uses.
    const parts = new Map();
    for (const group of groupBins(state.bins)) {
      const key = `${group.w}x${group.d}:${group.tab}`;
      if (!parts.has(key)) parts.set(key, { w: group.w, d: group.d, tab: group.tab, heights: [] });
      parts.get(key).heights.push(group.h);
    }
    clear(needed);
    if (!parts.size) needed.append(h('p', { class: 'hint' }, 'This layout has no bins yet.'));
    for (const part of parts.values()) {
      const missing = part.heights.filter((units) => !modelFor(state.models, { ...part, h: units }));
      const ref = referenceFor({ ...part, h: missing[0] || part.heights[0] });
      let status = h('span', { class: 'tag ok' }, 'ready');
      if (missing.length && ref.missing) status = h('span', { class: 'ref missing' }, ref.missing);
      else if (missing.length) status = h('a', { class: 'btn small', href: ref.url, target: '_blank', rel: 'noopener' }, 'Get on MakerWorld');
      needed.append(h('div', { class: 'item file-row' },
        h('div', { class: 'item-main static' },
          h('strong', null, `${part.w} × ${part.d}`, part.tab === 'none' ? null : h('span', { class: 'tag tab' }, tabText(part.tab))),
          h('span', { class: 'item-meta' },
            `${ref.missing ? '' : `${ref.listedAs} · `}heights ${part.heights.map((units) => `${units}u`).join(', ')}`)),
        status));
    }
    const usable = state.models.filter((m) => !m.problem);
    const unreadable = state.models.filter((m) => m.problem);
    library.textContent = `${plural(usable.length, 'profile')} in the library.` +
      (unreadable.length ? ` Not usable: ${unreadable.map((m) => `${m.file} (${m.problem})`).join('; ')}.` : '');

    // What the collection has that the library does not, each a link to its profile.
    const all = referenceProfiles();
    const lacking = all.filter((p) => !usable.some((m) => m.width === p.w && m.depth === p.d && m.tab === p.tab));
    const wasOpen = absent.open;
    clear(absent);
    absent.hidden = lacking.length === 0;
    absent.append(
      h('summary', null, `${lacking.length} of the collection's ${all.length} profiles are not in the library yet`),
      h('div', { class: 'chips' }, lacking.map((p) => h('a', { href: p.url, target: '_blank', rel: 'noopener' }, p.name))));
    absent.open = wasOpen;
  }

  const dialog = modal({
    title: 'Bin files', wide: true,
    body: h('div', null,
      h('p', { class: 'hint first' },
        'Print plates are built from 3MF files of the bins. Each print profile of ',
        h('a', { href: REFERENCE.url, target: '_blank', rel: 'noopener' }, `${REFERENCE.name} by ${REFERENCE.author}`),
        ' covers one footprint and tab variant in every height. Files are recognised by their shape, so their names do not matter.'),
      h('h3', null, 'Needed for this layout'),
      needed,
      h('h3', null, 'Library'),
      library,
      absent,
      h('div', { class: 'button-row' },
        h('button', { type: 'button', class: 'btn small', onClick: () => picker.click() }, 'Add 3MF files…')),
      progress,
      picker),
    footer: h('button', { type: 'button', class: 'btn primary', onClick: () => dialog.close() }, 'Done'),
  });
  const stop = subscribe(draw);
  dialog.addEventListener('close', stop);
  draw();
  refreshModels().catch(report);
}

// ---- help -----------------------------------------------------------------

export function openShortcutsDialog() {
  const rows = [
    ['Click a size, then the grid', 'Place a bin'],
    ['Drag on empty cells', 'Draw a bin'],
    ['Drag a bin / its handles', 'Move / resize'],
    ['Double-click a bin', 'Edit its label'],
    ['Arrow keys', 'Nudge the selected bin'],
    ['R', 'Rotate 90°'],
    ['T', 'Label tab: none, left, right'],
    ['D or Ctrl+D', 'Duplicate'],
    ['Delete or Backspace', 'Delete'],
    ['[ and ]', 'Lower / raise the bin height'],
    ['Ctrl+Z', 'Undo'],
    ['Ctrl+Shift+Z or Ctrl+Y', 'Redo'],
    ['B', 'Show or hide baseplate pieces'],
    ['V', 'Switch between 2D and 3D'],
    ['Esc', 'Stop placing / deselect'],
    ['Ctrl+S', 'Save now (it also saves by itself)'],
  ];
  modal({
    title: 'Keyboard and mouse',
    body: h('table', { class: 'shortcuts' }, h('tbody', null,
      rows.map(([keys, what]) => h('tr', null, h('th', { scope: 'row' }, keys), h('td', null, what))))),
    footer: h('p', { class: 'hint' }, 'On a Mac, use Cmd instead of Ctrl.'),
  });
}
