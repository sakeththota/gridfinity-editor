// App state, undo/redo and autosave. Views subscribe and re-render on change.

import * as api from './api.js';
import {
  canPlace, clamp, findFreeSpot, hasTab, newId, nextWall, rotatedRect, MAX_HEIGHT_U, TABS,
} from './core/geometry.js';

export const BIN_COLORS = [
  '#4f8ef7', '#34b3a0', '#57b05b', '#e2b93b', '#f08c3a',
  '#e5604f', '#d667a5', '#9274e0', '#8d99ae', '#454c5a',
];

const PREFS_KEY = 'gridfinity-editor';
const HISTORY_LIMIT = 200;
const AUTOSAVE_MS = 700;

function loadPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY)) || {};
  } catch {
    return {};
  }
}
const prefs = loadPrefs();

export const state = {
  presets: [],
  layouts: [], // summaries: { id, name, presetId, binCount, updatedAt }
  models: [], // 3MF print profiles in the server's library: { file, width, depth, tab, heights }
  settings: { printer: { name: '', bedWidth: 300, bedDepth: 300, spacing: 5, margin: 10, separateColors: false } },
  layout: null, // the open layout: { id, name, presetId, rev, updatedAt }
  bins: [], // bins of the open layout; replaced, never mutated
  selectedId: null,
  tool: { type: 'select' }, // or { type: 'place', w, d }
  newBin: {
    h: clamp(prefs.h || 3, 1, MAX_HEIGHT_U),
    color: prefs.color || BIN_COLORS[0],
    tab: TABS.includes(prefs.tab) ? prefs.tab : 'none',
  },
  view: '2d',
  showBaseplates: prefs.showBaseplates !== false,
  save: 'saved', // saved | dirty | saving | error | conflict
  canUndo: false,
  canRedo: false,
};

/** Set by the app: called when a save hits a newer version on the server. */
export const hooks = { onConflict: null, onLayoutGone: null };

// ---- subscriptions --------------------------------------------------------

const listeners = new Set();
let scheduled = false;

/** Call `listener` after every change. Returns a function that stops it. */
export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Batch re-renders: many changes in one task trigger a single render. */
export function notify() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    for (const listener of listeners) listener(state);
  });
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      h: state.newBin.h,
      color: state.newBin.color,
      tab: state.newBin.tab,
      showBaseplates: state.showBaseplates,
      lastLayoutId: state.layout?.id || prefs.lastLayoutId || null,
    }));
  } catch {
    // Private mode or blocked storage: preferences just do not persist.
  }
}

// ---- derived --------------------------------------------------------------

export function currentGrid() {
  if (!state.layout) return null;
  return state.presets.find((p) => p.id === state.layout.presetId) || null;
}

export function selectedBin() {
  return state.bins.find((b) => b.id === state.selectedId) || null;
}

// ---- undo / redo ----------------------------------------------------------

let undoStack = [];
let redoStack = [];
let lastCommit = { key: null, at: 0 };

function syncHistoryFlags() {
  state.canUndo = undoStack.length > 0;
  state.canRedo = redoStack.length > 0;
}

/**
 * Replace the bins and record an undo step. Rapid edits that share a
 * `coalesce` key (typing a label, nudging) collapse into one step.
 */
function commit(bins, { select, coalesce = null } = {}) {
  const now = Date.now();
  const merge = coalesce && coalesce === lastCommit.key && now - lastCommit.at < 1200 && undoStack.length > 0;
  if (!merge) {
    undoStack.push({ bins: state.bins, selectedId: state.selectedId });
    if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
  }
  lastCommit = { key: coalesce, at: now };
  redoStack = [];
  state.bins = bins;
  if (select !== undefined) state.selectedId = select;
  syncHistoryFlags();
  markDirty();
  notify();
}

function restore(from, to) {
  const snapshot = from.pop();
  if (!snapshot) return;
  to.push({ bins: state.bins, selectedId: state.selectedId });
  state.bins = snapshot.bins;
  state.selectedId = snapshot.bins.some((b) => b.id === snapshot.selectedId) ? snapshot.selectedId : null;
  lastCommit = { key: null, at: 0 };
  syncHistoryFlags();
  markDirty();
  notify();
}

export const undo = () => restore(undoStack, redoStack);
export const redo = () => restore(redoStack, undoStack);

// ---- editing --------------------------------------------------------------

export function select(id) {
  if (state.selectedId === id) return;
  state.selectedId = id;
  notify();
}

export function setTool(tool) {
  state.tool = tool;
  notify();
}

export function setNewBin(changes) {
  state.newBin = { ...state.newBin, ...changes };
  savePrefs();
  notify();
}

export function setView(view) {
  state.view = view;
  notify();
}

export function setShowBaseplates(show) {
  state.showBaseplates = show;
  savePrefs();
  notify();
}

/** Add a bin at rect {x, y, w, d}. Returns the new bin, or null if it does not fit. */
export function addBin(rect, extra = {}) {
  const grid = currentGrid();
  if (!grid || !canPlace(grid, state.bins, rect)) return null;
  const bin = {
    id: newId(),
    x: rect.x, y: rect.y, w: rect.w, d: rect.d,
    h: state.newBin.h, label: '', color: state.newBin.color, note: '',
    tab: state.newBin.tab, tabWall: 'back',
    ...extra,
  };
  commit([...state.bins, bin], { select: bin.id });
  return bin;
}

/** Change a bin. Geometry changes that overlap or leave the grid are refused. */
export function updateBin(id, changes, { coalesce = null } = {}) {
  const grid = currentGrid();
  const bin = state.bins.find((b) => b.id === id);
  if (!grid || !bin) return false;
  const next = { ...bin, ...changes };
  const moved = next.x !== bin.x || next.y !== bin.y || next.w !== bin.w || next.d !== bin.d;
  if (moved && !canPlace(grid, state.bins, next, id)) return false;
  if (Object.keys(changes).every((key) => next[key] === bin[key])) return true;
  commit(state.bins.map((b) => (b.id === id ? next : b)), { coalesce });
  return true;
}

export function removeBin(id) {
  if (!state.bins.some((b) => b.id === id)) return;
  commit(state.bins.filter((b) => b.id !== id), { select: state.selectedId === id ? null : state.selectedId });
}

export function rotateBin(id) {
  const grid = currentGrid();
  const bin = state.bins.find((b) => b.id === id);
  if (!grid || !bin) return false;
  // A quarter turn clockwise: the footprint swaps and a label tab moves one wall on.
  const turned = hasTab(bin) ? { tabWall: nextWall(bin.tabWall) } : {};
  if (bin.w === bin.d) return updateBin(id, turned);
  const rect = rotatedRect(grid, state.bins, bin);
  return rect ? updateBin(id, { ...rect, ...turned }) : false;
}

/** Set a bin's label tab ('none', 'left' or 'right') and optionally its wall. */
export function setTab(id, tab, tabWall) {
  const bin = state.bins.find((b) => b.id === id);
  if (!bin) return false;
  const wall = tab === 'none' ? 'back' : tabWall || bin.tabWall || 'back';
  return updateBin(id, { tab, tabWall: wall });
}

export function duplicateBin(id) {
  const grid = currentGrid();
  const bin = state.bins.find((b) => b.id === id);
  if (!grid || !bin) return null;
  const spot = findFreeSpot(grid, state.bins, bin.w, bin.d, bin);
  if (!spot) return null;
  const copy = { ...bin, ...spot, id: newId() };
  commit([...state.bins, copy], { select: copy.id });
  return copy;
}

export function nudgeBin(id, dx, dy) {
  const bin = state.bins.find((b) => b.id === id);
  if (!bin) return false;
  return updateBin(id, { x: bin.x + dx, y: bin.y + dy }, { coalesce: `nudge:${id}` });
}

// ---- autosave -------------------------------------------------------------

let savedBins = state.bins; // the bins array the server has
let saveTimer = null;
let inFlight = null;

function markDirty() {
  state.save = 'dirty';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveNow(), AUTOSAVE_MS);
}

/** Save the open layout if it has unsaved changes. Resolves to true on success. */
export async function saveNow({ overwrite = false } = {}) {
  clearTimeout(saveTimer);
  while (inFlight) await inFlight;
  const layout = state.layout;
  if (!layout) return true;
  if (state.bins === savedBins && !overwrite) {
    if (state.save !== 'saved') {
      state.save = 'saved';
      notify();
    }
    return true;
  }

  const bins = state.bins;
  state.save = 'saving';
  notify();
  inFlight = (async () => {
    try {
      const changes = overwrite ? { bins } : { bins, baseRev: layout.rev };
      const saved = await api.updateLayout(layout.id, changes);
      if (state.layout?.id === layout.id) {
        state.layout = { ...state.layout, rev: saved.rev, updatedAt: saved.updatedAt };
        savedBins = bins;
        state.save = state.bins === bins ? 'saved' : 'dirty';
      }
      return true;
    } catch (error) {
      if (state.layout?.id !== layout.id) return false;
      state.save = 'error';
      if (error.status === 409 && error.data?.current) {
        state.save = 'conflict'; // the user decides which version wins
        hooks.onConflict?.(error.data.current);
      } else if (error.status === 404) {
        hooks.onLayoutGone?.();
      } else {
        saveTimer = setTimeout(() => saveNow(), 5000); // offline or server down: keep trying
      }
      return false;
    } finally {
      inFlight = null;
      notify();
    }
  })();
  const ok = await inFlight;
  if (ok && state.layout?.id === layout.id && state.bins !== savedBins) markDirty();
  return ok;
}

export const hasUnsavedChanges = () => Boolean(state.layout) && state.bins !== savedBins;

// ---- layouts --------------------------------------------------------------

function adopt(doc) {
  state.layout = { id: doc.id, name: doc.name, presetId: doc.presetId, rev: doc.rev, updatedAt: doc.updatedAt };
  state.bins = doc.bins;
  savedBins = doc.bins;
  state.selectedId = null;
  state.tool = { type: 'select' };
  state.save = 'saved';
  undoStack = [];
  redoStack = [];
  syncHistoryFlags();
  clearTimeout(saveTimer);
  prefs.lastLayoutId = doc.id;
  savePrefs();
  if (location.hash !== `#/layout/${doc.id}`) history.replaceState(null, '', `#/layout/${doc.id}`);
  notify();
}

function closeLayout() {
  state.layout = null;
  state.bins = [];
  savedBins = state.bins;
  state.selectedId = null;
  state.save = 'saved';
  undoStack = [];
  redoStack = [];
  syncHistoryFlags();
  clearTimeout(saveTimer);
  history.replaceState(null, '', location.pathname + location.search);
  notify();
}

/** Replace the open layout with a version from the server (after a conflict). */
export const adoptServerVersion = adopt;

export async function refreshLayouts() {
  state.layouts = await api.listLayouts();
  notify();
}

export async function refreshPresets() {
  state.presets = await api.listPresets();
  notify();
}

export async function openLayout(id) {
  await saveNow();
  const [doc] = await Promise.all([api.getLayout(id), refreshPresets()]);
  adopt(doc);
}

export async function createLayout(name, presetId) {
  await saveNow();
  const doc = await api.createLayout({ name, presetId, bins: [] });
  adopt(doc);
  await refreshLayouts();
  return doc;
}

export async function renameLayout(id, name) {
  if (state.layout?.id === id) await saveNow();
  const saved = await api.updateLayout(id, { name });
  if (state.layout?.id === id) state.layout = { ...state.layout, name: saved.name, rev: saved.rev, updatedAt: saved.updatedAt };
  await refreshLayouts();
}

export async function duplicateLayout(id) {
  if (state.layout?.id === id) await saveNow();
  const copy = await api.duplicateLayout(id);
  await refreshLayouts();
  return copy;
}

export async function deleteLayout(id) {
  if (state.layout?.id === id) clearTimeout(saveTimer);
  await api.deleteLayout(id);
  if (state.layout?.id === id) closeLayout();
  await refreshLayouts();
}

export async function importLayout(doc) {
  await saveNow();
  const result = await api.importLayout(doc);
  await Promise.all([refreshPresets(), refreshLayouts()]);
  adopt(result.layout);
  return result;
}

export async function exportLayout() {
  await saveNow();
  return api.exportLayout(state.layout.id);
}

// ---- grid presets ---------------------------------------------------------

export async function savePreset(id, grid) {
  await saveNow(); // so the server checks the bins as they are now
  const preset = id ? await api.updatePreset(id, grid) : await api.createPreset(grid);
  await refreshPresets();
  return preset;
}

export async function deletePreset(id) {
  await api.deletePreset(id);
  await refreshPresets();
}

/**
 * Turn or mirror a whole grid on the server: its baseplate pieces and the bins
 * of every layout on it move together. The open layout is then reloaded, which
 * also clears its undo history (the same button turns it back).
 */
export async function transformGrid(presetId, op) {
  if (!(await saveNow())) throw new Error('Could not save your latest changes, so nothing was turned');
  const result = await api.transformPreset(presetId, op);
  const open = state.layout;
  // Fetch everything first, then switch over in one go, so the editor never
  // draws old bins on the turned grid.
  const [doc, presets, layouts] = await Promise.all([
    open && open.presetId === presetId ? api.getLayout(open.id) : null,
    api.listPresets(),
    api.listLayouts(),
  ]);
  state.presets = presets;
  state.layouts = layouts;
  if (doc && state.layout?.id === doc.id) adopt(doc);
  else notify();
  return result;
}

// ---- bin model library ----------------------------------------------------

export async function refreshModels() {
  state.models = await api.listModels();
  notify();
}

/** Upload 3MF files one by one. Resolves to [{ name, entry }] or [{ name, error }]. */
export async function addModelFiles(files, onProgress) {
  const results = [];
  for (const [index, file] of [...files].entries()) {
    onProgress?.(index + 1, files.length, file.name);
    try {
      results.push({ name: file.name, entry: await api.uploadModel(file) });
    } catch (error) {
      results.push({ name: file.name, error: error.message });
    }
  }
  await refreshModels();
  return results;
}

// ---- printer settings -----------------------------------------------------

let settingsTimer = null;

export function setPrinter(changes) {
  state.settings = { ...state.settings, printer: { ...state.settings.printer, ...changes } };
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => api.saveSettings(state.settings).catch(() => {}), 500);
  notify();
}

// ---- startup --------------------------------------------------------------

export function layoutIdFromHash() {
  const match = location.hash.match(/^#\/layout\/([\w-]+)$/);
  return match ? match[1] : null;
}

/** Load presets, settings and the layout list, then open the most relevant layout. */
export async function init() {
  const [presets, layouts, settings] = await Promise.all([api.listPresets(), api.listLayouts(), api.getSettings()]);
  state.presets = presets;
  state.layouts = layouts;
  state.settings = settings;
  refreshModels().catch(() => {}); // only needed for building plates; the editor works without it

  const wanted = [layoutIdFromHash(), prefs.lastLayoutId, layouts[0]?.id];
  const id = wanted.find((candidate) => candidate && layouts.some((l) => l.id === candidate));
  if (id) adopt(await api.getLayout(id));
  notify();
}
