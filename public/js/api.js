// Thin client for the server API. URLs are relative, so the app also works
// when a reverse proxy serves it under a path prefix (with a trailing slash).

async function request(method, path, body) {
  const options = { method, cache: 'no-store' };
  if (body !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
    // keepalive lets a save finish while the tab is closing; browsers cap it at 64 KB.
    if (method === 'PUT' && options.body.length < 60000) options.keepalive = true;
  }
  let response;
  try {
    response = await fetch(`api/${path}`, options);
  } catch {
    const error = new Error('Cannot reach the server');
    error.offline = true;
    throw error;
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.error || `Request failed (${response.status})`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

export const listPresets = () => request('GET', 'presets');
export const createPreset = (grid) => request('POST', 'presets', grid);
export const updatePreset = (id, grid) => request('PUT', `presets/${id}`, grid);
export const deletePreset = (id) => request('DELETE', `presets/${id}`);
export const transformPreset = (id, op) => request('POST', `presets/${id}/transform`, { op });

export const listLayouts = () => request('GET', 'layouts');
export const getLayout = (id) => request('GET', `layouts/${id}`);
export const createLayout = (layout) => request('POST', 'layouts', layout);
export const updateLayout = (id, changes) => request('PUT', `layouts/${id}`, changes);
export const deleteLayout = (id) => request('DELETE', `layouts/${id}`);
export const duplicateLayout = (id) => request('POST', `layouts/${id}/duplicate`, {});
export const exportLayout = (id) => request('GET', `layouts/${id}/export`);
export const importLayout = (doc) => request('POST', 'import', doc);

export const listModels = () => request('GET', 'models');

/** Add a 3MF print profile to the library. Resolves to what the server recognised it as. */
export async function uploadModel(file) {
  const response = await fetch(`api/models?name=${encodeURIComponent(file.name)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `Upload failed (${response.status})`);
  return data;
}

/** Build print plates. Resolves to { blob, fileName, skipped } (a .3mf, or a .zip of several). */
export async function buildPlates(plan) {
  const response = await fetch('api/plates', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(plan),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || `Could not build the plates (${response.status})`);
  }
  const fileName = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') || '')?.[1] || 'plates.3mf';
  return { blob: await response.blob(), fileName, skipped: Number(response.headers.get('X-Skipped-Parts') || 0) };
}

export const getSettings = () => request('GET', 'settings');
export const saveSettings = (settings) => request('PUT', 'settings', settings);
