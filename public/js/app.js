// App shell: top bar, menu, keyboard shortcuts, view switching, startup.

import { $, downloadText, h, icon, slug, toast } from './dom.js';
import { clamp, tabSpan, MAX_HEIGHT_U } from './core/geometry.js';
import { printListCsv } from './core/printlist.js';
import * as store from './state.js';
import * as api from './api.js';
import { createEditor } from './editor2d.js';
import { initPanels } from './panels.js';
import {
  choose, gridSummary, openBinFilesDialog, openGridForm, openGridsDialog, openLayoutsDialog, openNewLayoutDialog,
  openShortcutsDialog, openTurnGridDialog,
} from './dialogs.js';

const { state } = store;
const report = (error) => toast(error.message || 'Something went wrong', { type: 'error', duration: 6000 });

// ---- views ----------------------------------------------------------------

const view2d = $('#view-2d');
const view3d = $('#view-3d');
const panels = initPanels({ onExportCsv: exportCsv, onBinFiles: openBinFilesDialog });
const editor = createEditor(view2d, { toast, onEditLabel: () => panels.focusLabel() });
let preview = null; // created the first time the 3D view is opened

async function show3d() {
  store.setView('3d');
  if (preview) return;
  try {
    const { Preview3D } = await import('./preview3d.js');
    preview = new Preview3D(view3d, { onSelect: (id) => store.select(id) });
    render();
  } catch (error) {
    console.error(error);
    store.setView('2d');
    toast('The 3D preview could not start on this device', { type: 'error' });
  }
}

// ---- top bar --------------------------------------------------------------

const nameInput = $('#layout-name');
const SAVE_TEXT = {
  saved: 'Saved', dirty: 'Unsaved changes', saving: 'Saving…',
  error: 'Not saved. Retrying…', conflict: 'Not saved: changed elsewhere',
};

$('#btn-undo').append(icon('undo'));
$('#btn-redo').append(icon('redo'));
$('#btn-menu').append(icon('menu'));
$('#btn-baseplates').prepend(icon('layers', 17)); // shown instead of the text on phones
$('#bin-rotate').prepend(icon('rotate', 15));
$('#bin-duplicate').prepend(icon('copy', 15));
$('#bin-delete').prepend(icon('trash', 15));

$('#btn-undo').addEventListener('click', store.undo);
$('#btn-redo').addEventListener('click', store.redo);
$('#btn-2d').addEventListener('click', () => store.setView('2d'));
$('#btn-3d').addEventListener('click', show3d);
$('#btn-baseplates').addEventListener('click', () => store.setShowBaseplates(!state.showBaseplates));
$('#btn-layouts').addEventListener('click', () => openLayoutsDialog({ onImport: importFile }));
$('#btn-first-layout').addEventListener('click', openNewLayoutDialog);
$('#btn-place-done').addEventListener('click', () => store.setTool({ type: 'select' }));
$('#save-status').addEventListener('click', () => store.saveNow());
$('#grid-chip').addEventListener('click', () => {
  const grid = store.currentGrid();
  if (grid) openGridForm(grid);
});

async function commitName() {
  const layout = state.layout;
  const name = nameInput.value.trim();
  if (!layout) return;
  if (!name || name === layout.name) {
    nameInput.value = layout.name;
    return;
  }
  try {
    await store.renameLayout(layout.id, name);
  } catch (error) {
    nameInput.value = layout.name;
    report(error);
  }
}
nameInput.addEventListener('change', commitName);
nameInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') nameInput.blur();
  if (event.key === 'Escape') {
    nameInput.value = state.layout?.name || '';
    nameInput.blur();
  }
});

// ---- menu -----------------------------------------------------------------

const menu = $('#menu');
const menuButton = $('#btn-menu');
const closeMenu = () => {
  menu.hidden = true;
  menuButton.setAttribute('aria-expanded', 'false');
};
menuButton.addEventListener('click', (event) => {
  event.stopPropagation();
  menu.hidden = !menu.hidden;
  menuButton.setAttribute('aria-expanded', String(!menu.hidden));
});
document.addEventListener('click', (event) => {
  if (!menu.hidden && !menu.contains(event.target)) closeMenu();
});

const MENU_ACTIONS = {
  'new-layout': openNewLayoutDialog,
  layouts: () => openLayoutsDialog({ onImport: importFile }),
  grids: openGridsDialog,
  'turn-grid': () => {
    const grid = store.currentGrid();
    if (grid) openTurnGridDialog(grid.id);
  },
  import: importFile,
  'export-json': exportJson,
  'export-csv': exportCsv,
  'bin-files': openBinFilesDialog,
  shortcuts: openShortcutsDialog,
};
menu.addEventListener('click', (event) => {
  const item = event.target.closest('[data-action]');
  if (!item || item.disabled) return;
  closeMenu();
  MENU_ACTIONS[item.dataset.action]();
});

// ---- import / export ------------------------------------------------------

async function importDoc(text) {
  try {
    const result = await store.importLayout(JSON.parse(text));
    toast(result.presetCreated
      ? `Imported "${result.layout.name}" and added the grid "${result.preset.name}"`
      : `Imported "${result.layout.name}"`);
  } catch (error) {
    report(error instanceof SyntaxError ? new Error('That file is not valid JSON') : error);
  }
}

function importFile() {
  const input = h('input', { type: 'file', accept: '.json,application/json' });
  input.addEventListener('change', async () => {
    if (input.files[0]) importDoc(await input.files[0].text());
  });
  input.click();
}

async function exportJson() {
  if (!state.layout) return;
  try {
    const doc = await store.exportLayout();
    downloadText(`${slug(state.layout.name)}.gridfinity.json`, JSON.stringify(doc, null, 2), 'application/json');
  } catch (error) {
    report(error);
  }
}

function exportCsv() {
  if (!state.layout) return;
  // The BOM makes Excel read the file as UTF-8.
  downloadText(`${slug(state.layout.name)}-print-list.csv`, `﻿${printListCsv(state.bins)}`, 'text/csv;charset=utf-8');
}

// Dropping an exported .json file anywhere on the page imports it.
document.addEventListener('dragover', (event) => {
  if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
});
document.addEventListener('drop', async (event) => {
  const files = [...(event.dataTransfer?.files || [])];
  if (!files.length) return;
  event.preventDefault();
  // 3MF files go to the bin file library; anything else is read as a layout export.
  const models = files.filter((file) => /\.3mf$/i.test(file.name));
  if (!models.length) {
    importDoc(await files[0].text());
    return;
  }
  toast(`Reading ${models.length} bin file${models.length === 1 ? '' : 's'}…`);
  const results = await store.addModelFiles(models);
  const failed = results.filter((result) => result.error);
  if (failed.length) report(new Error(failed.map((result) => result.error).join(' ')));
  else toast(`Added ${results.length} bin file${results.length === 1 ? '' : 's'} to the library`);
});

// ---- keyboard -------------------------------------------------------------

const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

document.addEventListener('keydown', (event) => {
  if (document.querySelector('dialog[open]')) return;
  const target = event.target;
  const typing = target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
  const mod = event.metaKey || event.ctrlKey;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;

  if (mod && key === 's') {
    event.preventDefault();
    store.saveNow();
    return;
  }
  if (typing) return; // text fields keep their own keys, including undo
  if (key === 'Escape') {
    if (!menu.hidden) closeMenu();
    else if (editor.cancel()) return;
    else if (state.tool.type === 'place') store.setTool({ type: 'select' });
    else store.select(null);
    return;
  }
  if (mod) {
    if (key === 'z') {
      event.preventDefault();
      if (event.shiftKey) store.redo();
      else store.undo();
    } else if (key === 'y') {
      event.preventDefault();
      store.redo();
    } else if (key === 'd') {
      event.preventDefault();
      duplicateSelected();
    }
    return;
  }
  if (event.altKey || !state.layout) return;

  if (key === 'b') return void toggleBaseplates();
  if (key === 'v') return void (state.view === '2d' ? show3d() : store.setView('2d'));
  if (key === '?') return void openShortcutsDialog();

  const bin = store.selectedBin();
  if (!bin) return;
  if (ARROWS[key]) {
    event.preventDefault();
    store.nudgeBin(bin.id, ...ARROWS[key]);
  } else if (key === 'Delete' || key === 'Backspace') {
    event.preventDefault();
    store.removeBin(bin.id);
  } else if (key === 'r') {
    if (!store.rotateBin(bin.id)) toast('No room to rotate it here');
  } else if (key === 'd') {
    duplicateSelected();
  } else if (key === 't') {
    // Cycle the label tab: none, left, right. A one-cell wall has no left or right.
    const span = tabSpan(bin);
    const next = !span ? 'left' : bin.tab === 'left' && span.along > 1 ? 'right' : 'none';
    store.setTab(bin.id, next);
  } else if (key === '[' || key === '-') {
    store.updateBin(bin.id, { h: clamp(bin.h - 1, 1, MAX_HEIGHT_U) }, { coalesce: `height:${bin.id}` });
  } else if (key === ']' || key === '+' || key === '=') {
    store.updateBin(bin.id, { h: clamp(bin.h + 1, 1, MAX_HEIGHT_U) }, { coalesce: `height:${bin.id}` });
  }
});

function duplicateSelected() {
  const bin = store.selectedBin();
  if (bin && !store.duplicateBin(bin.id)) toast('No free space for a copy');
}

function toggleBaseplates() {
  if (store.currentGrid()?.baseplates?.length) store.setShowBaseplates(!state.showBaseplates);
}

// ---- rendering ------------------------------------------------------------

function render() {
  const grid = store.currentGrid();
  const open = Boolean(state.layout && grid);

  $('#doc-info').hidden = !open;
  $('#workspace').classList.toggle('no-layout', !open);
  $('#empty-state').hidden = open;
  document.title = open ? `${state.layout.name} · Gridfinity Layouts` : 'Gridfinity Layouts';

  if (open) {
    if (document.activeElement !== nameInput) nameInput.value = state.layout.name;
    $('#grid-chip').textContent = `${grid.name} · ${gridSummary(grid)}`;
    const status = $('#save-status');
    status.textContent = SAVE_TEXT[state.save];
    status.dataset.state = state.save;
  }

  $('#btn-undo').disabled = !state.canUndo;
  $('#btn-redo').disabled = !state.canRedo;
  $('#btn-2d').classList.toggle('active', state.view === '2d');
  $('#btn-3d').classList.toggle('active', state.view === '3d');
  $('#btn-2d').disabled = $('#btn-3d').disabled = !open;

  const hasPieces = Boolean(grid?.baseplates?.length);
  const plates = $('#btn-baseplates');
  plates.disabled = !hasPieces;
  plates.setAttribute('aria-pressed', String(hasPieces && state.showBaseplates));
  plates.title = hasPieces ? 'Show the baseplate pieces and their seams (B)' : 'This grid has no baseplate pieces. Add them in the grid settings.';

  for (const item of menu.querySelectorAll('[data-needs-layout]')) item.disabled = !open;

  view2d.hidden = !open || state.view !== '2d';
  view3d.hidden = !open || state.view !== '3d';

  const banner = $('#place-banner');
  banner.hidden = !(open && state.tool.type === 'place' && state.view === '2d');
  if (!banner.hidden) $('#place-text').textContent = `Placing ${state.tool.w} × ${state.tool.d} bins: click the grid`;

  if (!open) return;
  panels.render();
  if (state.view === '2d') editor.render();
  else if (preview) {
    preview.update({ grid, bins: state.bins, selectedId: state.selectedId, showBaseplates: state.showBaseplates });
  }
}

store.subscribe(render);

// ---- saving across devices ------------------------------------------------

store.hooks.onConflict = async (serverVersion) => {
  const choice = await choose({
    title: 'Changed on another device',
    message: `"${state.layout.name}" was saved somewhere else while you were editing it here. Which version do you want to keep?`,
    options: [
      { label: 'Load the other version', value: 'theirs' },
      { label: 'Keep my version', value: 'mine', style: 'primary' },
    ],
  });
  if (choice === 'mine') store.saveNow({ overwrite: true });
  else if (choice === 'theirs') store.adoptServerVersion(serverVersion);
};

store.hooks.onLayoutGone = () => {
  toast('This layout was deleted on another device. Your next change will not be saved.', { type: 'error', duration: 8000 });
};

/** Pick up changes made on another device when this tab comes back into view. */
async function syncFromServer() {
  const layout = state.layout;
  if (!layout || store.hasUnsavedChanges() || state.save !== 'saved') return;
  try {
    const [doc] = await Promise.all([api.getLayout(layout.id), store.refreshPresets()]);
    const unchangedHere = state.layout?.id === layout.id && !store.hasUnsavedChanges();
    if (unchangedHere && doc.rev !== state.layout.rev) store.adoptServerVersion(doc);
  } catch {
    // Offline or deleted elsewhere: the next save reports it.
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') store.saveNow();
  else syncFromServer();
});
window.addEventListener('pagehide', () => store.saveNow());
window.addEventListener('beforeunload', (event) => {
  if (!store.hasUnsavedChanges()) return;
  // If the last save failed (server unreachable, or a conflict nobody
  // resolved), warn before leaving; otherwise the keepalive save goes through.
  const failing = state.save === 'error' || state.save === 'conflict';
  store.saveNow();
  if (failing) event.preventDefault();
});
window.addEventListener('hashchange', () => {
  const id = store.layoutIdFromHash();
  if (id && id !== state.layout?.id) store.openLayout(id).catch(report);
});

// ---- startup --------------------------------------------------------------

async function start() {
  try {
    await store.init();
  } catch (error) {
    $('#empty-title').textContent = 'Cannot reach the server';
    $('#empty-text').textContent = `${error.message}. Check that the container is running, then reload.`;
    $('#btn-first-layout').hidden = true;
    render();
    return;
  }
  render();
  if (!state.layouts.length) openNewLayoutDialog();
}

start();
