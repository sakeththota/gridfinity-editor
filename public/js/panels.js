// Side panels: the size palette, the selected-bin inspector, the print list
// and the print-plate planner.

import { $, choiceRow, clear, downloadBlob, h, s, stepper, toast } from './dom.js';
import { buildPlates } from './api.js';
import {
  MAX_BIN_CELLS, MAX_HEIGHT_U, binMm, cellStats, hasTab, heightMm, isTooTall, platesUnder, tabSpan,
} from './core/geometry.js';
import { groupBins, modelFor, partOf, tabText } from './core/printlist.js';
import { REFERENCE, referenceFor } from './core/reference.js';
import { planPlates, usableArea } from './core/packing.js';
import {
  BIN_COLORS, state, currentGrid, selectedBin, select, setTool, setNewBin, setPrinter,
  updateBin, removeBin, rotateBin, duplicateBin, setTab,
} from './state.js';
import { inkFor } from './core/text.js';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "all 02x03 left-tab · plate 4" as a link to that profile, or why there is none. */
function referenceLine(part) {
  const ref = referenceFor(part);
  if (ref.missing) return h('span', { class: 'ref missing' }, ref.missing);
  return h('a', {
    class: 'ref', href: ref.url, target: '_blank', rel: 'noopener',
    title: `Open this print profile on MakerWorld and pick plate ${ref.plate} (${ref.plateName})`,
  }, `${ref.listedAs} · plate ${ref.plate} (H${part.h})`);
}

/** A row of colour swatches plus a custom colour well. Returns an update function. */
function swatchRow(host, onPick) {
  const buttons = BIN_COLORS.map((color) => h('button', {
    type: 'button', class: 'swatch', style: `--c:${color}`, title: color, 'aria-label': `Color ${color}`,
    onClick: () => onPick(color, false),
  }));
  const custom = h('input', { type: 'color', 'aria-label': 'Custom color', onInput: () => onPick(custom.value, true) });
  const well = h('label', { class: 'swatch custom', title: 'Custom color' }, custom);
  host.append(...buttons, well);
  return (current) => {
    buttons.forEach((button, i) => button.classList.toggle('active', BIN_COLORS[i] === current));
    const isCustom = !BIN_COLORS.includes(current);
    well.classList.toggle('active', isCustom);
    well.style.setProperty('--c', isCustom ? current : 'transparent');
    if (document.activeElement !== custom) custom.value = current;
  };
}

export function initPanels({ onExportCsv, onBinFiles }) {
  const workspace = $('#workspace');

  // ---- tabs (only visible on narrow screens) ------------------------------

  const tabs = $('#tabs');
  const showTab = (name) => {
    workspace.dataset.tab = name;
    for (const button of tabs.querySelectorAll('button')) button.setAttribute('aria-selected', button.dataset.tab === name);
  };
  tabs.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-tab]');
    if (!button) return;
    // On phones, tapping the open tab again folds the panel away to give the
    // grid the whole screen; tapping any tab brings it back.
    const fold = button.dataset.tab === workspace.dataset.tab && workspace.dataset.collapsed !== 'true';
    workspace.dataset.collapsed = String(fold);
    showTab(button.dataset.tab);
  });
  showTab('add');

  // ---- palette ------------------------------------------------------------

  const picker = $('#size-picker');
  const caption = $('#size-caption');
  let hoverSize = null;
  for (let d = 1; d <= MAX_BIN_CELLS; d++) {
    for (let w = 1; w <= MAX_BIN_CELLS; w++) {
      picker.append(h('button', { type: 'button', 'data-w': w, 'data-d': d, 'aria-label': `${w} wide by ${d} deep` }));
    }
  }
  const sizeOf = (event) => {
    const button = event.target.closest('button[data-w]');
    return button ? { w: Number(button.dataset.w), d: Number(button.dataset.d) } : null;
  };
  picker.addEventListener('pointerover', (event) => {
    if (event.pointerType === 'touch') return;
    hoverSize = sizeOf(event) || hoverSize;
    renderPalette();
  });
  picker.addEventListener('pointerleave', () => {
    hoverSize = null;
    renderPalette();
  });
  picker.addEventListener('click', (event) => {
    const size = sizeOf(event);
    if (!size) return;
    const tool = state.tool;
    const same = tool.type === 'place' && tool.w === size.w && tool.d === size.d;
    setTool(same ? { type: 'select' } : { type: 'place', ...size });
  });

  const newHeight = stepper({ min: 1, max: MAX_HEIGHT_U, label: 'height of new bins', suffix: 'u', onChange: (v) => setNewBin({ h: v }) });
  $('#new-height').append(newHeight.el);
  const setNewColor = swatchRow($('#new-color'), (color) => setNewBin({ color }));
  const TAB_OPTIONS = [['none', 'None'], ['left', 'Left'], ['right', 'Right']];
  const newTab = choiceRow({ options: TAB_OPTIONS, label: 'Label tab on new bins', onPick: (tab) => setNewBin({ tab }) });
  $('#new-tab').append(newTab.el);

  function renderPalette() {
    const armed = state.tool.type === 'place' ? state.tool : null;
    const shown = hoverSize || armed;
    for (const button of picker.children) {
      const w = Number(button.dataset.w);
      const d = Number(button.dataset.d);
      button.classList.toggle('lit', Boolean(shown) && w <= shown.w && d <= shown.d);
      button.classList.toggle('armed', Boolean(armed) && !hoverSize && w <= armed.w && d <= armed.d);
      button.setAttribute('aria-pressed', Boolean(armed) && armed.w === w && armed.d === d);
    }
    if (shown) {
      caption.textContent = `${shown.w} × ${shown.d} · ${binMm(shown.w)} × ${binMm(shown.d)} mm`;
    } else {
      caption.textContent = 'Pick a size, then click the grid';
    }
    caption.classList.toggle('strong', Boolean(shown));
    newHeight.set(state.newBin.h);
    $('#new-height-mm').textContent = `${heightMm(state.newBin.h)} mm`;
    setNewColor(state.newBin.color);
    newTab.set(state.newBin.tab);
  }

  // ---- selected bin -------------------------------------------------------

  const form = $('#bin-form');
  const labelInput = $('#bin-label');
  const noteInput = $('#bin-note');
  let shownId = null;

  const resize = (changes, complaint) => {
    const bin = selectedBin();
    if (!bin) return false;
    if (updateBin(bin.id, changes)) return true;
    toast(complaint);
    return false;
  };
  const binW = stepper({ min: 1, max: MAX_BIN_CELLS, label: 'width', onChange: (w) => resize({ w }, 'No room to make it wider') });
  const binD = stepper({ min: 1, max: MAX_BIN_CELLS, label: 'depth', onChange: (d) => resize({ d }, 'No room to make it deeper') });
  const binH = stepper({
    min: 1, max: MAX_HEIGHT_U, label: 'height', suffix: 'u',
    onChange: (units) => {
      const bin = selectedBin();
      if (bin) updateBin(bin.id, { h: units });
    },
  });
  $('#bin-w').append(binW.el);
  $('#bin-d').append(binD.el);
  $('#bin-h').append(binH.el);

  // Label tab: none / left / right, and the wall it is on.
  const binTab = choiceRow({
    options: TAB_OPTIONS, label: 'Label tab',
    onPick: (tab) => {
      const bin = selectedBin();
      if (bin) setTab(bin.id, tab);
    },
  });
  const binTabWall = choiceRow({
    options: [['back', 'Back'], ['right', 'Right'], ['front', 'Front'], ['left', 'Left']], label: 'Wall with the tab',
    onPick: (wall) => {
      const bin = selectedBin();
      if (bin && hasTab(bin)) setTab(bin.id, bin.tab, wall);
    },
  });
  $('#bin-tab').append(binTab.el);
  $('#bin-tab-wall').append(binTabWall.el);
  const setBinColor = swatchRow($('#bin-color'), (color, dragging) => {
    const bin = selectedBin();
    if (bin) updateBin(bin.id, { color }, { coalesce: dragging ? `color:${bin.id}` : null });
  });

  labelInput.addEventListener('input', () => {
    const bin = selectedBin();
    if (bin) updateBin(bin.id, { label: labelInput.value }, { coalesce: `label:${bin.id}` });
  });
  noteInput.addEventListener('input', () => {
    const bin = selectedBin();
    if (bin) updateBin(bin.id, { note: noteInput.value }, { coalesce: `note:${bin.id}` });
  });
  labelInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') labelInput.blur();
  });
  $('#bin-rotate').addEventListener('click', () => {
    const bin = selectedBin();
    if (bin && !rotateBin(bin.id)) toast('No room to rotate it here');
  });
  $('#bin-duplicate').addEventListener('click', () => {
    const bin = selectedBin();
    if (bin && !duplicateBin(bin.id)) toast('No free space for a copy');
  });
  $('#bin-delete').addEventListener('click', () => {
    const bin = selectedBin();
    if (bin) removeBin(bin.id);
  });

  function renderInspector() {
    const grid = currentGrid();
    const bin = grid && selectedBin();
    form.hidden = !bin;
    $('#bin-none').hidden = Boolean(bin);
    if (!bin) {
      shownId = null;
      return;
    }
    const switched = bin.id !== shownId;
    // On narrow screens, picking a bin brings its fields into view. Not while
    // the palette is armed, so placing several bins in a row is not interrupted.
    if (switched && state.tool.type === 'select') showTab('bin');
    shownId = bin.id;

    binW.set(bin.w);
    binD.set(bin.d);
    binH.set(bin.h);
    $('#bin-size').textContent =
      `${binMm(bin.w)} × ${binMm(bin.d)} × ${heightMm(bin.h)} mm · column ${bin.x + 1}, row ${bin.y + 1}`;

    const notes = [];
    if (isTooTall(grid, bin)) {
      notes.push(`Taller than this grid's ${grid.maxHeightU}u limit (${heightMm(grid.maxHeightU)} mm).`);
    }
    const warning = $('#bin-warning');
    warning.hidden = notes.length === 0;
    warning.textContent = notes.join(' ');

    const pieces = platesUnder(grid, bin).length;
    const seam = $('#bin-seam');
    seam.hidden = pieces < 2;
    seam.textContent = `Sits across ${pieces} baseplate pieces.`;

    // On a wall one cell long the tab spans it, so there is no left or right to pick.
    const span = tabSpan(bin);
    const single = span ? span.along === 1 : bin.w === 1;
    binTab.buttons[1].textContent = single ? 'Tab' : 'Left';
    binTab.buttons[2].hidden = single;
    binTab.set(span ? (single ? 'left' : bin.tab) : 'none');
    $('#bin-tab-wall-field').hidden = !span;
    binTabWall.set(span ? span.wall : 'back');
    clear($('#bin-file')).append('Print: ', referenceLine({ ...partOf(bin), h: bin.h }));

    if (switched || document.activeElement !== labelInput) labelInput.value = bin.label;
    if (switched || document.activeElement !== noteInput) noteInput.value = bin.note;
    setBinColor(bin.color);
  }

  // ---- print list ---------------------------------------------------------

  const openGroups = new Set();
  let listMemo = {};
  $('#btn-csv').addEventListener('click', onExportCsv);

  function renderList() {
    const grid = currentGrid();
    if (!grid) return;
    if (listMemo.bins === state.bins && listMemo.grid === grid && listMemo.selected === state.selectedId) return;
    listMemo = { bins: state.bins, grid, selected: state.selectedId };

    const stats = cellStats(grid, state.bins);
    clear($('#stats')).append(
      h('div', { class: 'stat' }, h('strong', null, state.bins.length), h('span', null, 'bins')),
      h('div', { class: 'stat' }, h('strong', null, `${stats.used} / ${stats.total}`), h('span', null, 'cells used')),
      h('div', { class: stats.empty ? 'stat' : 'stat full' }, h('strong', null, stats.empty), h('span', null, 'cells empty')),
    );

    const tall = state.bins.filter((bin) => isTooTall(grid, bin));
    const warnings = clear($('#warnings'));
    if (tall.length) {
      warnings.append(h('button', { type: 'button', class: 'notice warn', onClick: () => select(tall[0].id) },
        `${plural(tall.length, 'bin')} taller than the ${grid.maxHeightU}u limit of this grid`));
    }

    const list = clear($('#print-list'));
    $('#btn-csv').disabled = state.bins.length === 0;
    if (!state.bins.length) {
      list.append(h('p', { class: 'hint' }, 'Nothing to print yet. Add bins and they will be counted here by size and height.'));
      return;
    }
    for (const group of groupBins(state.bins)) {
      const details = h('details', { class: 'group', open: openGroups.has(group.key) },
        h('summary', null,
          h('span', { class: 'count' }, `${group.count}×`),
          h('span', { class: 'size' }, `${group.w} × ${group.d}`),
          h('span', { class: 'height' }, `${group.h}u`),
          group.tab === 'none' ? null : h('span', { class: 'tag tab' }, tabText(group.tab)),
          h('span', { class: 'mm' }, `${binMm(group.w)} × ${binMm(group.d)} × ${heightMm(group.h)} mm`),
          referenceLine(group)),
        h('ul', null, group.bins.map((bin) => h('li', null,
          h('button', {
            type: 'button', class: bin.id === state.selectedId ? 'bin-row active' : 'bin-row',
            onClick: () => select(bin.id),
          },
          h('span', { class: 'dot', style: `--c:${bin.color}` }),
          h('span', { class: 'text' },
            h('span', { class: bin.label ? 'name' : 'name unnamed' }, bin.label || 'No label'),
            bin.note ? h('span', { class: 'note' }, bin.note) : null),
          isTooTall(grid, bin) ? h('span', { class: 'tag warn' }, 'too tall') : null,
          h('span', { class: 'where' }, `col ${bin.x + 1} · row ${bin.y + 1}`))))));
      details.addEventListener('toggle', () => {
        if (details.open) openGroups.add(group.key);
        else openGroups.delete(group.key);
      });
      list.append(details);
    }
  }

  // ---- print plates -------------------------------------------------------

  let plateMemo = {};
  const printerFields = {
    bedWidth: $('#printer-width'), bedDepth: $('#printer-depth'), spacing: $('#printer-spacing'), margin: $('#printer-margin'),
  };
  for (const [key, input] of Object.entries(printerFields)) {
    input.addEventListener('change', () => {
      const value = Number(input.value);
      const next = { ...state.settings.printer, [key]: value };
      const usable = usableArea(next);
      const ok = Number.isFinite(value) && value >= Number(input.min) && value <= Number(input.max) && usable.w >= 10 && usable.d >= 10;
      if (ok) setPrinter({ [key]: value });
      else {
        input.value = state.settings.printer[key];
        toast(`Use ${input.min} to ${input.max} mm, leaving some usable bed area`);
      }
    });
  }
  $('#printer-name').addEventListener('change', (event) => setPrinter({ name: event.target.value.trim().slice(0, 60) }));
  $('#printer-colors').addEventListener('change', (event) => setPrinter({ separateColors: event.target.checked }));

  /** Download the planned plates as 3MF files: all of them, or just plate `only`. */
  async function downloadPlates(only) {
    const printer = state.settings.printer;
    const plan = planPlates(state.bins, printer);
    const chosen = only === undefined ? plan.plates : plan.plates.slice(only, only + 1);
    if (!chosen.length || !state.layout) return;
    const plates = chosen.map((plate) => plate.items.map((item) => ({
      ...partOf(item.part.bin), h: item.part.bin.h, x: item.x, y: item.y, width: item.w, depth: item.d,
    })));
    try {
      const built = await buildPlates({
        name: state.layout.name, bedDepth: printer.bedDepth, plates, first: (only || 0) + 1, total: plan.plates.length,
      });
      downloadBlob(built.fileName, built.blob);
      if (built.skipped) {
        toast(`${plural(built.skipped, 'bin')} left out: there is no print file for them yet`, { type: 'error', duration: 6000 });
      }
    } catch (error) {
      toast(error.message, { type: 'error', duration: 6000 });
    }
  }
  $('#btn-plates-3mf').addEventListener('click', () => downloadPlates());
  $('#btn-bin-files').addEventListener('click', onBinFiles);

  function renderPlates() {
    const printer = state.settings.printer;
    if (plateMemo.bins === state.bins && plateMemo.printer === printer && plateMemo.models === state.models) return;
    plateMemo = { bins: state.bins, printer, models: state.models };

    // Which parts can be printed from the files in the library.
    const parts = groupBins(state.bins);
    const ready = parts.filter((part) => modelFor(state.models, part)).length;
    const files = $('#plate-files');
    files.classList.toggle('warn-text', ready < parts.length);
    files.textContent = !parts.length ? ''
      : ready === parts.length ? `Print files are ready for all ${plural(parts.length, 'part')}.`
        : `${parts.length - ready} of ${plural(parts.length, 'part')} have no print file yet. See Bin files.`;
    $('#btn-plates-3mf').disabled = ready === 0;

    for (const [key, input] of Object.entries(printerFields)) {
      if (document.activeElement !== input) input.value = printer[key];
    }
    if (document.activeElement !== $('#printer-name')) $('#printer-name').value = printer.name || '';
    $('#printer-colors').checked = Boolean(printer.separateColors);
    $('#printer-summary').textContent = `${printer.name || 'Printer'} · ${printer.bedWidth} × ${printer.bedDepth} mm bed`;

    const plan = planPlates(state.bins, printer);
    const count = plan.plates.length;
    $('#plate-count').textContent = plural(count, 'plate');
    const summary = clear($('#plate-summary'));
    if (!state.bins.length) summary.append('Add bins to see how many plates they take.');
    else {
      summary.append(`${plural(state.bins.length - plan.oversize.length, 'bin')} packed ${printer.spacing} mm apart, ` +
        `${printer.margin} mm from the bed edge. An estimate: your slicer may arrange them differently.`);
    }
    if (plan.oversize.length) {
      summary.append(h('span', { class: 'notice warn block' },
        `${plural(plan.oversize.length, 'bin')} too big for this bed: ` +
        [...new Set(plan.oversize.map((p) => `${p.bin.w}×${p.bin.d}`))].join(', ')));
    }

    const host = clear($('#plates'));
    const usable = usableArea(printer);
    plan.plates.forEach((plate, index) => {
      const svg = s('svg', { viewBox: `0 0 ${printer.bedWidth} ${printer.bedDepth}`, class: 'plate' },
        s('rect', { x: 0, y: 0, width: printer.bedWidth, height: printer.bedDepth, rx: 6, class: 'bed' }),
        s('rect', { x: printer.margin, y: printer.margin, width: usable.w, height: usable.d, class: 'usable' }));
      for (const item of plate.items) {
        const size = Math.min(26, item.w / 3.2, item.d / 1.6);
        svg.append(
          s('rect', { x: item.x, y: item.y, width: item.w, height: item.d, rx: 3.75, fill: item.part.bin.color, class: 'part' }),
          s('text', {
            x: item.x + item.w / 2, y: item.y + item.d / 2, 'font-size': size, fill: inkFor(item.part.bin.color), class: 'part-label',
          }, `${Math.min(item.part.bin.w, item.part.bin.d)}×${Math.max(item.part.bin.w, item.part.bin.d)}`));
      }
      host.append(h('figure', null, svg, h('figcaption', null,
        `Plate ${index + 1} · ${plural(plate.items.length, 'bin')} · `,
        h('button', { type: 'button', class: 'link', title: `Download plate ${index + 1} as a 3MF`, onClick: () => downloadPlates(index) }, '3MF'))));
    });
  }

  const referenceLink = $('#reference-link');
  referenceLink.href = REFERENCE.url;
  referenceLink.textContent = `${REFERENCE.name} (MakerWorld)`;

  function render() {
    renderPalette();
    renderInspector();
    renderList();
    renderPlates();
  }

  return {
    render,
    showTab,
    focusLabel() {
      showTab('bin');
      if (!form.hidden) {
        labelInput.focus();
        labelInput.select();
      }
    },
  };
}
