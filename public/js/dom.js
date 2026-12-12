// Small DOM helpers. User text always goes in as text nodes, never as HTML.

const SVG_NS = 'http://www.w3.org/2000/svg';
const PROPS = new Set(['value', 'checked', 'disabled', 'hidden', 'textContent', 'htmlFor', 'selected', 'open']);

function build(el, attrs, children) {
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (PROPS.has(key) && !(el instanceof SVGElement)) el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

/** Create an HTML element: h('button', { class: 'btn', onClick: fn }, 'Save') */
export const h = (tag, attrs, ...children) => build(document.createElement(tag), attrs, children);

/** Create an SVG element. */
export const s = (tag, attrs, ...children) => build(document.createElementNS(SVG_NS, tag), attrs, children);

export const $ = (selector, root = document) => root.querySelector(selector);

export function clear(el) {
  el.replaceChildren();
  return el;
}

// Feather-style stroke icons (24 x 24). Static markup, safe to inject.
const ICONS = {
  undo: '<polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/>',
  redo: '<polyline points="15 14 20 9 15 4"/><path d="M4 20v-7a4 4 0 0 1 4-4h12"/>',
  rotate: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  menu: '<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  minus: '<line x1="5" y1="12" x2="19" y2="12"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  edit: '<path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  warning: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
};

export function icon(name, size = 18) {
  const el = s('svg', {
    class: 'icon', viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true',
    fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  });
  el.innerHTML = ICONS[name] || '';
  return el;
}

// ---- toasts ---------------------------------------------------------------

let lastToast = { message: '', at: 0 };

export function toast(message, { type = 'info', duration = 3200 } = {}) {
  const now = Date.now();
  if (message === lastToast.message && now - lastToast.at < 1500) return; // no stacks of the same message
  lastToast = { message, at: now };
  // An open dialog sits in the browser's top layer, above everything in the
  // page, so toasts move into the topmost dialog to stay visible.
  const host = $('#toasts') || h('div', { id: 'toasts', class: 'toasts', 'aria-live': 'polite' });
  const dialogs = document.querySelectorAll('dialog[open]');
  const home = dialogs.length ? dialogs[dialogs.length - 1] : document.body;
  if (host.parentElement !== home) home.append(host);
  const el = h('div', { class: `toast ${type}`, role: 'status' }, message);
  host.append(el);
  setTimeout(() => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 250);
  }, duration);
}

// ---- small widgets --------------------------------------------------------

/**
 * A [-] 3 [+] number stepper. Returns { el, set(value) }.
 * onChange may return false to refuse a value; the field then snaps back.
 */
export function stepper({ min, max, label, suffix = '', onChange }) {
  const input = h('input', { type: 'number', min, max, step: 1, inputmode: 'numeric', 'aria-label': label });
  let current = min;
  const commit = (value) => {
    const next = Math.min(max, Math.max(min, Math.round(Number(value))));
    if (value === '' || !Number.isFinite(next) || next === current || onChange(next) === false) {
      input.value = current;
      return;
    }
    input.value = next;
  };
  const minus = h('button', { type: 'button', class: 'step', 'aria-label': `Decrease ${label}`, onClick: () => commit(current - 1) }, icon('minus', 14));
  const plus = h('button', { type: 'button', class: 'step', 'aria-label': `Increase ${label}`, onClick: () => commit(current + 1) }, icon('plus', 14));
  input.addEventListener('change', () => commit(input.value));
  const el = h('span', { class: 'stepper' }, minus, input, suffix ? h('span', { class: 'suffix' }, suffix) : null, plus);
  return {
    el,
    set(value) {
      current = value;
      if (document.activeElement !== input) input.value = value;
      minus.disabled = value <= min;
      plus.disabled = value >= max;
    },
  };
}

/** A row of either/or buttons. Returns { el, buttons, set(value) }. */
export function choiceRow({ options, label, onPick }) {
  const buttons = options.map(([value, text]) =>
    h('button', { type: 'button', 'data-value': value, onClick: () => onPick(value) }, text));
  const el = h('div', { class: 'segmented small', role: 'group', 'aria-label': label }, buttons);
  return {
    el,
    buttons,
    set(value) {
      for (const button of buttons) {
        const on = button.dataset.value === value;
        button.classList.toggle('active', on);
        button.setAttribute('aria-pressed', String(on));
      }
    },
  };
}

/** Save text as a file download. */
export function downloadText(filename, text, mime) {
  downloadBlob(filename, new Blob([text], { type: mime }));
}

/** Save a blob as a file download. */
export function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const link = h('a', { href: url, download: filename, style: 'display:none' });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function slug(name) {
  return (name || 'layout').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'layout';
}
