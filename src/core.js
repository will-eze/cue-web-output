'use strict';
// Pure logic for Cue Web Output, kept free of Electron so it can be unit tested
// (test/core.test.js): URL normalising, display listing and matching, settings
// migration, and picking a free display for a new output.

const BG_NAMES = ['green', 'blue', 'black', 'page'];
const normalizeBg = (bg) => (BG_NAMES.includes(bg) ? bg : 'green');

/**
 * A pasted URL as an absolute http(s) URL, or null. Without a scheme, https:// is
 * added, or http:// for localhost and IPv4 addresses (local graphics servers such as
 * H2R serve plain http). "host:port/…" is a host and port, not a scheme.
 */
function normalizeUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[a-z0-9.-]+:\d+(?:[/?#]|$)/i.test(s);
  if (!hasScheme) {
    const host = s.split(/[/?#:]/)[0].toLowerCase();
    const local = host === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
    s = `${local ? 'http' : 'https'}://${s}`;
  }
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch { return null; }
}

// ── Displays ─────────────────────────────────────────────────────────────────
// A chosen monitor is saved as { label, bounds }. It is matched by label (the
// monitor's own name, e.g. "DELL P2419H" / "ATEM Mini") because Windows hands out new
// display ids, and often new positions, when a monitor is unplugged and plugged back in.
// Bounds are only a tie-break between identical monitors and a fallback when a
// display reports no name.

const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
const validBounds = (b) => !!b && isNum(b.x) && isNum(b.y) && isNum(b.width) && isNum(b.height);
const copyBounds = (b) => ({ x: b.x, y: b.y, width: b.width, height: b.height });

const sameBounds = (a, b) => !!a && !!b &&
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

const byPosition = (a, b) => a.x - b.x || a.y - b.y;

/**
 * The connected displays as the control window shows them, numbered left to right
 * (then top to bottom), which is also the number "Identify displays" puts on each
 * screen. `label` is the monitor's own name or null; `name` is what to show.
 */
function listDisplays(all, primaryId) {
  return [...all]
    .sort((a, b) => byPosition(a.bounds, b.bounds))
    .map((d, i) => ({
      id: d.id,
      num: i + 1,
      label: d.label || null,
      name: d.label || `Display ${i + 1}`,
      bounds: copyBounds(d.bounds),
      primary: d.id === primaryId,
    }));
}

/** What gets saved for a chosen display. */
function describeDisplay(d) {
  return { label: d.label || null, bounds: copyBounds(d.bounds) };
}

function sanitizeDisplay(t) {
  if (!t || typeof t !== 'object') return null;
  const label = typeof t.label === 'string' && t.label ? t.label : null;
  const bounds = validBounds(t.bounds) ? copyBounds(t.bounds) : null;
  return label || bounds ? { label, bounds } : null;
}

// Resolve a saved display against what is connected now: by label first, then
// (several monitors with the same name) exact bounds, same resolution, nearest
// position. Without a label, or when no monitor of that name is connected,
// exact bounds only.
function findDisplay(target, all) {
  if (!target) return null;
  const b = target.bounds;
  const named = target.label ? all.filter((d) => d.label === target.label) : [];
  if (named.length === 1) return named[0];
  if (named.length > 1) {
    if (!b) return named[0];
    const exact = named.find((d) => sameBounds(d.bounds, b));
    if (exact) return exact;
    const sized = named.filter((d) => d.bounds.width === b.width && d.bounds.height === b.height);
    const pool = sized.length ? sized : named;
    const dist = (d) => Math.hypot(d.bounds.x - b.x, d.bounds.y - b.y);
    return pool.reduce((best, d) => (dist(d) < dist(best) ? d : best));
  }
  return all.find((d) => sameBounds(d.bounds, b)) || null;
}

const targetKey = (t) => JSON.stringify([t.label || null, t.bounds ? [t.bounds.x, t.bounds.y, t.bounds.width, t.bounds.height] : null]);

// Several different saved targets with the same monitor name (identical monitors,
// one per output). Each must get its own monitor.
function matchSameNamed(group, named) {
  const pairs = new Map();
  const tb = (g) => g.target.bounds;
  // 1. Each has its own exact match: nothing moved.
  const exact = group.map((g) => tb(g) && named.find((d) => sameBounds(d.bounds, tb(g))));
  if (exact.every(Boolean) && new Set(exact.map((d) => d.id)).size === exact.length) {
    group.forEach((g, i) => pairs.set(g.key, exact[i]));
    return pairs;
  }
  // 2. Same number of them, but moved: Windows renumbered the coordinates (a monitor
  //    was added or removed elsewhere). Renumbering keeps their order, so pair them
  //    left to right; nearest-position would hand both outputs the same screen.
  if (named.length === group.length && group.every(tb)) {
    const gs = [...group].sort((a, b) => byPosition(tb(a), tb(b)));
    const ds = [...named].sort((a, b) => byPosition(a.bounds, b.bounds));
    gs.forEach((g, i) => pairs.set(g.key, ds[i]));
    return pairs;
  }
  // 3. One of them unplugged (or one added): best pairs first, exact bounds, then
  //    same resolution, then nearest. Whatever is left over waits.
  const cost = (g, d) => {
    const b = tb(g);
    if (!b) return 1e12;
    if (sameBounds(d.bounds, b)) return 0;
    const resized = d.bounds.width === b.width && d.bounds.height === b.height ? 0 : 1e9;
    return 1 + resized + Math.hypot(d.bounds.x - b.x, d.bounds.y - b.y);
  };
  const cands = [];
  for (const g of group) for (const d of named) cands.push({ g, d, c: cost(g, d) });
  cands.sort((a, b) => a.c - b.c);
  const usedD = new Set();
  for (const { g, d } of cands) {
    if (pairs.has(g.key) || usedD.has(d.id)) continue;
    pairs.set(g.key, d);
    usedD.add(d.id);
  }
  return pairs;
}

/**
 * Resolve several saved targets at once so that different targets never land on
 * the same monitor. Identical targets share a result. Returns an array aligned
 * with `targets` (display or null).
 */
function resolveDisplays(targets, all) {
  const distinct = new Map(); // key -> target
  for (const t of targets) if (t) distinct.set(targetKey(t), t);
  const found = new Map(); // key -> display
  const claimed = new Set();

  const byLabel = new Map();
  for (const [key, target] of distinct) {
    if (!target.label) continue;
    if (!byLabel.has(target.label)) byLabel.set(target.label, []);
    byLabel.get(target.label).push({ key, target });
  }
  for (const [label, group] of byLabel) {
    const named = all.filter((d) => d.label === label);
    if (!named.length) continue;
    const pairs = group.length === 1
      ? new Map([[group[0].key, findDisplay(group[0].target, named)]])
      : matchSameNamed(group, named);
    for (const [key, d] of pairs) if (d) { found.set(key, d); claimed.add(d.id); }
  }
  // No name, or that name isn't connected: exact bounds, on a monitor no other
  // target already has by name.
  for (const [key, target] of distinct) {
    if (found.has(key) || !target.bounds) continue;
    const d = all.find((x) => !claimed.has(x.id) && sameBounds(x.bounds, target.bounds));
    if (d) { found.set(key, d); claimed.add(d.id); }
  }
  return targets.map((t) => (t ? found.get(targetKey(t)) || null : null));
}

/**
 * Where each output is (or would be) shown. Live outputs are resolved together so
 * two of them never share a monitor; stopped ones individually, only to show their
 * choice. Returns Map(output id -> display | null).
 */
function resolveOutputs(outputs, all) {
  const res = new Map();
  const live = outputs.filter((o) => o.active);
  resolveDisplays(live.map((o) => o.display), all).forEach((d, i) => res.set(live[i].id, d));
  for (const o of outputs) if (!o.active) res.set(o.id, findDisplay(o.display, all));
  return res;
}

/**
 * A display for a new output: one no output uses yet, preferring a non-main
 * screen (the main one is usually the operator's). Null if every one is taken.
 * `displays` is listDisplays() output; `usedIds` the ids already in use.
 */
function freeDisplay(displays, usedIds) {
  const used = new Set(usedIds);
  const free = displays.filter((d) => !used.has(d.id));
  return free.find((d) => !d.primary) || free[0] || null;
}

// ── Settings ─────────────────────────────────────────────────────────────────
// settings.json, 1.1.0 on: { version: 2, outputs: [ { id, name, url, display, bg,
// active, muted } ] }. 1.0.x kept one output's fields at the top level (and 1.0.0/1
// saved `displayBounds` instead of `display`); that becomes the first output.
// `openAtLogin` lives in the OS login items, not here, so it stays global.

const SETTINGS_VERSION = 2;

function defaultOutput(id, name) {
  return { id, name, url: '', display: null, bg: 'green', active: false, muted: true };
}

const outputNumber = (id) => {
  const m = /^o(\d+)$/.exec(String(id));
  return m ? Number(m[1]) : 0;
};

/** The next free output id ("o1", "o2", …). */
function nextOutputId(outputs) {
  return `o${outputs.reduce((n, o) => Math.max(n, outputNumber(o.id)), 0) + 1}`;
}

/** "Output N" with the lowest N no output is already called. */
function defaultName(outputs) {
  const names = new Set(outputs.map((o) => o.name));
  let n = 1;
  while (names.has(`Output ${n}`)) n++;
  return `Output ${n}`;
}

function cleanName(name) {
  return typeof name === 'string' ? name.trim().slice(0, 40) : '';
}

function sanitizeOutput(raw, taken) {
  const o = raw && typeof raw === 'object' ? raw : {};
  let id = typeof o.id === 'string' && /^o\d+$/.test(o.id) ? o.id : null;
  if (!id || taken.some((t) => t.id === id)) id = nextOutputId(taken);
  // Kept as saved (it was normalised when it was entered), so nothing is lost.
  const url = typeof o.url === 'string' ? o.url.trim() : '';
  return {
    id,
    name: cleanName(o.name) || defaultName(taken),
    url,
    display: sanitizeDisplay(o.display) || sanitizeDisplay({ label: null, bounds: o.displayBounds }),
    bg: normalizeBg(o.bg),
    active: o.active === true,
    muted: o.muted !== false,
  };
}

/**
 * Any settings.json content (parsed JSON, or null when missing/unreadable) to the
 * current shape. `migrated` is true when it came from the 1.0.x single-output form.
 */
function migrateSettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const outputs = [];
  let migrated = false;
  if (Array.isArray(src.outputs)) {
    for (const o of src.outputs) outputs.push(sanitizeOutput(o, outputs));
  } else if (['url', 'display', 'displayBounds', 'bg', 'active', 'muted'].some((k) => k in src)) {
    // 1.0.x: one output, top level.
    migrated = true;
    outputs.push(sanitizeOutput({ ...src, id: 'o1', name: 'Output 1' }, outputs));
  }
  if (!outputs.length) outputs.push(defaultOutput('o1', 'Output 1'));
  return { settings: { version: SETTINGS_VERSION, outputs }, migrated };
}

module.exports = {
  BG_NAMES,
  normalizeBg,
  normalizeUrl,
  sameBounds,
  listDisplays,
  describeDisplay,
  findDisplay,
  resolveDisplays,
  resolveOutputs,
  freeDisplay,
  defaultOutput,
  nextOutputId,
  defaultName,
  cleanName,
  migrateSettings,
  SETTINGS_VERSION,
};
