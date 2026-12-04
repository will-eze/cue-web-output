const { app, BrowserWindow, ipcMain, screen, session, webFrameMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { BG, applyBackground, paintFrame } = require('./background');
const core = require('./core');

// ── Cue Web Output (standalone) ───────────────────────────────────────────────
// Puts external web pages (e.g. a UNO / H2R / Singular overlay output URL, or
// Cue's own Remote Output link) on chosen displays as frameless, chrome-less
// fullscreen windows over a solid key colour. Same behaviour as Cue's Web Output,
// without needing Cue installed. Since 1.1.0 there can be several outputs, each
// its own window on its own monitor with its own URL, background and state; every
// rule below holds per output.
//
// Security: an output loads an ARBITRARY REMOTE page, so it gets no preload, a
// full sandbox, its own session partition, denied permissions, no popups and
// http(s)-only navigation.

const PARTITION = 'persist:web-output';

if (!app.requestSingleInstanceLock()) app.quit();

// ── Settings (JSON in userData) ───────────────────────────────────────────────
// { version, outputs: [{ id, name, url, display, bg, active, muted }] } (core.js).
// Each `display` is the chosen monitor as { label, bounds }, matched by label (see
// core.findDisplay) because Windows hands out new display ids, and often new
// positions, when a monitor is unplugged and plugged back in.
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings = { version: core.SETTINGS_VERSION, outputs: [] };

function loadSettings() {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch {}
  const { settings: s, migrated } = core.migrateSettings(raw);
  settings = s;
  if (migrated) {
    // 1.0.x single-output file: keep a copy (lets an older build be run again), then
    // write the new shape. A 1.0.x label-less display gets its label the next time
    // its output opens on it.
    try {
      const backup = path.join(app.getPath('userData'), 'settings-1.0.json');
      if (!fs.existsSync(backup)) fs.copyFileSync(settingsFile(), backup);
    } catch {}
    writeSettings();
  }
}
function writeSettings() {
  try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch {}
}

const getOutput = (id) => settings.outputs.find((o) => o.id === id) || null;
function saveOutput(id, patch) {
  const o = getOutput(id);
  if (!o) return;
  Object.assign(o, patch);
  writeSettings();
}

// ── Runtime state per output ──────────────────────────────────────────────────
// win: its BrowserWindow (null when down); retryTimer; status for the control UI.
const runtime = new Map();
function rt(id) {
  if (!runtime.has(id)) runtime.set(id, { win: null, retryTimer: null, status: { live: false, loading: false, error: null } });
  return runtime.get(id);
}
const liveWin = (id) => {
  const w = runtime.get(id)?.win;
  return w && !w.isDestroyed() ? w : null;
};

let control = null;

const allDisplays = () => screen.getAllDisplays();
const listDisplays = () => core.listDisplays(allDisplays(), screen.getPrimaryDisplay().id);

// Live (or waiting-to-be-live) outputs are resolved together so two never share a
// monitor, even with identical monitor names.
function resolveAll() {
  return core.resolveOutputs(settings.outputs, allDisplays());
}
const resolveOne = (id) => resolveAll().get(id) || null;

function getState() {
  const displays = listDisplays();
  const res = resolveAll();
  const usedBy = new Map(); // display id -> [{ id, name }] of live outputs on it
  for (const o of settings.outputs) {
    const d = res.get(o.id);
    if (d && (o.active || liveWin(o.id))) {
      if (!usedBy.has(d.id)) usedBy.set(d.id, []);
      usedBy.get(d.id).push({ id: o.id, name: o.name });
    }
  }
  const configured = [...res.values()].filter(Boolean).map((d) => d.id);
  return {
    openAtLogin: app.getLoginItemSettings().openAtLogin,
    displays: displays.map((d) => ({ ...d, liveOutputs: usedBy.get(d.id) || [] })),
    outputs: settings.outputs.map((o) => {
      const d = res.get(o.id);
      return {
        id: o.id,
        name: o.name,
        url: o.url,
        displayId: d?.id ?? null,
        displayLabel: o.display ? (o.display.label || null) : null,
        displayChosen: !!o.display,
        // Nothing chosen yet: offer a monitor no other output uses.
        suggestedDisplayId: o.display ? null : core.freeDisplay(displays, configured)?.id ?? null,
        bg: o.bg,
        muted: o.muted,
        active: o.active,
        ...rt(o.id).status,
      };
    }),
  };
}

function emit() {
  if (control && !control.isDestroyed()) control.webContents.send('state', getState());
}
function setStatus(id, patch) {
  const r = rt(id);
  r.status = { ...r.status, ...patch };
  emit();
}

let sessionReady = false;
function getSession() {
  const ses = session.fromPartition(PARTITION);
  if (!sessionReady) {
    sessionReady = true;
    ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    ses.setPermissionCheckHandler(() => false);
  }
  return ses;
}

function clearRetry(id) {
  const r = runtime.get(id);
  if (r?.retryTimer) { clearTimeout(r.retryTimer); r.retryTimer = null; }
}

// Mid-show resilience: a network blip or renderer crash must not leave the screen
// on a dead frame — retry the load every 3s until it sticks.
function scheduleRetry(id) {
  clearRetry(id);
  const r = rt(id);
  r.retryTimer = setTimeout(() => {
    r.retryTimer = null;
    const w = liveWin(id);
    const o = getOutput(id);
    if (w && o?.url) w.loadURL(o.url).catch(() => {});
  }, 3000);
}

function enforceFullScreen(w, tries = 8) {
  if (!w || w.isDestroyed() || w.isFullScreen()) return;
  w.setFullScreen(true);
  if (tries > 0) setTimeout(() => enforceFullScreen(w, tries - 1), 200);
}

// Keep a live window covering exactly its display, in place: same window, same
// loaded page, no reload. Windows renumbers display coordinates whenever ANY monitor
// is added or removed, and drags/resizes our windows (out of fullscreen, under the
// taskbar) while it does, so this runs on every display event and on a watchdog.
// Never close + reopen a window for this; a reload shows the desktop for seconds.
const near = (a, b) => Math.abs(a - b) <= 2; // DPI rounding between mixed-scale screens
const fitted = (r, b) => near(r.x, b.x) && near(r.y, b.y) && near(r.width, b.width) && near(r.height, b.height);

function fitToDisplay(w, d) {
  if (!w || w.isDestroyed() || !d) return;
  w.setAlwaysOnTop(true, 'screen-saver'); // above the taskbar, re-asserted after a re-layout
  if (w.isFullScreen() && fitted(w.getBounds(), d.bounds)) return;
  // Leave fullscreen, move onto the display's new rect, enter fullscreen there.
  // w._refitting: our own setFullScreen(false) must not trip the leave-full-screen re-assert.
  w._refitting = true;
  try {
    if (w.isFullScreen()) w.setFullScreen(false);
    w.setBounds(d.bounds);
    w.setFullScreen(true);
  } finally { w._refitting = false; }
  enforceFullScreen(w);
}

function fitAll() {
  const res = resolveAll();
  for (const o of settings.outputs) {
    const w = liveWin(o.id);
    const target = res.get(o.id);
    if (w && target) fitToDisplay(w, target);
  }
}

// Nothing may show over a live output. On Windows every always-on-top window
// (Task Manager, call pop-ups, other apps' "on top" windows, a tooltip) shares one
// band, and whichever was raised last wins, so being always-on-top once is not
// enough: each live output is raised to the top of that band again every second,
// and at once when it loses focus or its on-top flag, or is minimised or hidden.
// moveTop never activates the window, so the operator's typing is never stolen.
// (Windows' own Start menu, Alt+Tab and notifications sit above every app and
// cannot be covered; fullscreen apps turn on Do Not Disturb by default.)
function keepOnTop(w) {
  if (!w || w.isDestroyed() || w._closing) return; // never bring back one going down
  if (!w.isVisible()) w.showInactive();
  w.setAlwaysOnTop(true, 'screen-saver');
  w.moveTop();
}
function keepAllOnTop() {
  for (const o of settings.outputs) keepOnTop(liveWin(o.id));
}

let watchdog = null;
let topdog = null;
function startWatchdog() {
  if (watchdog) return;
  watchdog = setInterval(fitAll, 2000);
  topdog = setInterval(keepAllOnTop, 1000);
}

const waitingMessage = (o) => `Waiting for ${o?.display?.label || 'the display'} to reconnect…`;

function closeWindow(id) {
  clearRetry(id);
  const r = runtime.get(id);
  const w = r?.win;
  if (r) r.win = null;
  if (w && !w.isDestroyed()) w.close();
}

// One display = one output: another output already live (or waiting to come back
// live) on this monitor.
function liveOutputOn(displayId, exceptId) {
  const res = resolveAll();
  return settings.outputs.find((o) => o.id !== exceptId && (o.active || liveWin(o.id)) &&
    res.get(o.id)?.id === displayId) || null;
}

function start(id, { url, displayId, bg } = {}) {
  const o = getOutput(id);
  if (!o) return { ok: false, error: 'That output no longer exists.' };

  // Validate everything before saving anything: a refused change must not move a
  // live output's saved display (the watchdog would then drag it there).
  let norm;
  if (url !== undefined) {
    norm = core.normalizeUrl(url);
    if (!norm) return { ok: false, error: 'Enter a valid http(s) URL.' };
  }
  let picked = null;
  if (displayId !== undefined && displayId !== null) {
    picked = allDisplays().find((d) => String(d.id) === String(displayId)) || null;
    if (!picked) return { ok: false, error: 'Choose a connected display.' };
  }
  const newUrl = norm ?? o.url;
  if (!newUrl) return { ok: false, error: 'Enter a URL first.' };
  // Its saved display: resolved together with the other live outputs if this one is
  // live (or waiting), on its own if stopped (the clash check below covers sharing).
  const target = picked || resolveAll().get(id);
  if (!target) {
    return o.display
      ? { ok: false, waiting: true, error: `${o.display.label || 'That display'} is not connected. Choose a connected display.` }
      : { ok: false, error: 'Choose a connected display.' };
  }
  const clash = liveOutputOn(target.id, id);
  if (clash) {
    const where = listDisplays().find((d) => d.id === target.id);
    return {
      ok: false,
      error: `${clash.name} is already live on ${where ? `${where.num}: ${where.name}` : 'that display'}. ` +
        'One display takes one output: stop that one first, or pick another display.',
    };
  }

  if (norm !== undefined) saveOutput(id, { url: norm });
  if (bg !== undefined) saveOutput(id, { bg: core.normalizeBg(bg) });

  closeWindow(id);
  // Refresh the stored label + bounds from the live display (fills in the label for
  // settings saved by 1.0.x, and keeps the tie-break bounds current).
  saveOutput(id, { active: true, display: core.describeDisplay(target) });

  const w = new BrowserWindow({
    x: target.bounds.x,
    y: target.bounds.y,
    width: target.bounds.width,
    height: target.bounds.height,
    fullscreen: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    minimizable: false,
    show: true,
    backgroundColor: BG[o.bg] || '#000000',
    title: `Web Output: ${o.name}`,
    webPreferences: {
      session: getSession(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  const r = rt(id);
  r.win = w;
  const mine = () => r.win === w;
  w.webContents.setAudioMuted(!!o.muted);
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('will-navigate', (e, dest) => {
    if (!/^https?:/i.test(dest)) e.preventDefault();
  });
  // Esc on an output (if it has focus) takes that output down, and only that one —
  // a way out when an output covers the only screen.
  w.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') { e.preventDefault(); if (mine()) stop(id); }
  });
  w.webContents.on('did-start-loading', () => { if (mine()) setStatus(id, { loading: true }); });
  // No pointer and the key colour from the moment each document commits, not only
  // once its DOM is ready: a pointer resting on the screen must not show while a
  // page loads, reloads or retries. Then again at DOM ready and load (below).
  w.webContents.on('did-navigate', () => { if (mine()) applyBackground(w, getOutput(id)?.bg); });
  w.webContents.on('did-frame-navigate', (_e, _url, _code, _status, isMainFrame, processId, routingId) => {
    if (!mine() || isMainFrame) return;
    const f = webFrameMain.fromId(processId, routingId);
    if (f) paintFrame(f, getOutput(id)?.bg);
  });
  // Key colour as soon as the page's DOM exists (not only once every image and
  // script has loaded), and again for each iframe that loads after (background.js).
  w.webContents.on('dom-ready', () => { if (mine()) applyBackground(w, getOutput(id)?.bg); });
  w.webContents.on('did-frame-finish-load', (_e, isMainFrame, processId, routingId) => {
    if (!mine() || isMainFrame) return;
    const f = webFrameMain.fromId(processId, routingId);
    if (f) paintFrame(f, getOutput(id)?.bg);
  });
  w.webContents.on('did-finish-load', () => {
    if (!mine()) return;
    clearRetry(id);
    applyBackground(w, getOutput(id)?.bg);
    enforceFullScreen(w);
    setStatus(id, { loading: false, error: null });
  });
  w.webContents.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
    if (!mine() || !isMainFrame || code === -3 /* ERR_ABORTED (superseded) */) return;
    setStatus(id, { loading: false, error: `${desc || 'Load failed'} (${code}) — retrying…` });
    scheduleRetry(id);
  });
  w.webContents.on('render-process-gone', () => {
    if (!mine()) return;
    setStatus(id, { error: 'Page crashed — reloading…' });
    scheduleRetry(id);
  });
  w.setAlwaysOnTop(true, 'screen-saver');
  w.on('close', () => { w._closing = true; });
  w.on('blur', () => { if (mine()) keepOnTop(w); });
  w.on('always-on-top-changed', (_e, onTop) => { if (mine() && !onTop) keepOnTop(w); });
  w.on('minimize', () => { if (mine()) { w.restore(); keepOnTop(w); } });
  w.on('hide', () => { if (mine()) keepOnTop(w); });
  w.on('leave-full-screen', () => { if (!w._refitting && !w.isDestroyed()) w.setFullScreen(true); });
  w.on('closed', () => {
    if (mine()) {
      r.win = null;
      clearRetry(id);
      saveOutput(id, { active: false });
      setStatus(id, { live: false, loading: false });
    }
  });

  w.loadURL(newUrl).catch(() => {}); // failures surface via did-fail-load
  setStatus(id, { live: true, loading: true, error: null });
  return { ok: true };
}

// Open an output that should be live (launch, its monitor reconnecting). If its
// display isn't plugged in, wait for it (display events) instead of failing.
function reopen(id) {
  const o = getOutput(id);
  const r = start(id);
  if (r.ok) return;
  if (r.waiting && o?.url) { setStatus(id, { live: true, loading: false, error: waitingMessage(o) }); return; }
  saveOutput(id, { active: false });
  setStatus(id, { live: false, loading: false, error: r.error });
}

function stop(id) {
  if (!getOutput(id)) return { ok: false, error: 'That output no longer exists.' };
  saveOutput(id, { active: false });
  closeWindow(id);
  setStatus(id, { live: false, loading: false, error: null });
  return { ok: true };
}

function reload(id) {
  const w = liveWin(id);
  if (w) w.webContents.reloadIgnoringCache();
  return { ok: true };
}

function configure(id, { url, displayId, bg, muted, name } = {}) {
  const o = getOutput(id);
  if (!o) return { ok: false, error: 'That output no longer exists.' };
  if (url !== undefined) {
    const norm = url ? core.normalizeUrl(url) : '';
    if (url && !norm) return { ok: false, error: 'Enter a valid http(s) URL.' };
    saveOutput(id, { url: norm });
  }
  if (displayId !== undefined) {
    // Moving a live output goes through start() (with its clash check).
    if (o.active || liveWin(id)) return { ok: false, error: 'Use Update Output to move a live output.' };
    const d = displayId == null ? null : allDisplays().find((x) => String(x.id) === String(displayId));
    if (displayId != null && !d) return { ok: false, error: 'Choose a connected display.' };
    saveOutput(id, { display: d ? core.describeDisplay(d) : null });
  }
  if (bg !== undefined) {
    saveOutput(id, { bg: core.normalizeBg(bg) });
    applyBackground(liveWin(id), o.bg);
  }
  if (muted !== undefined) {
    saveOutput(id, { muted: !!muted });
    liveWin(id)?.webContents.setAudioMuted(!!muted);
  }
  if (name !== undefined) {
    saveOutput(id, { name: core.cleanName(name) || core.defaultName(settings.outputs.filter((x) => x.id !== id)) });
    liveWin(id)?.setTitle(`Web Output: ${o.name}`);
  }
  emit();
  return { ok: true };
}

function addOutput() {
  const id = core.nextOutputId(settings.outputs);
  const o = core.defaultOutput(id, core.defaultName(settings.outputs));
  // More monitors than outputs: start on one nobody uses yet.
  const used = [...resolveAll().values()].filter(Boolean).map((d) => d.id);
  const free = core.freeDisplay(listDisplays(), used);
  if (free) o.display = core.describeDisplay(allDisplays().find((d) => d.id === free.id));
  settings.outputs.push(o);
  writeSettings();
  emit();
  return { ok: true, id };
}

function removeOutput(id) {
  const o = getOutput(id);
  if (!o) return { ok: true };
  if (o.active || liveWin(id)) return { ok: false, error: 'Stop this output before removing it.' };
  if (settings.outputs.length <= 1) return { ok: false, error: 'There has to be at least one output.' };
  closeWindow(id);
  runtime.delete(id);
  settings.outputs = settings.outputs.filter((x) => x.id !== id);
  writeSettings();
  emit();
  return { ok: true };
}

function startAll() {
  const results = [];
  for (const o of settings.outputs) {
    if (o.active || liveWin(o.id) || !o.url) continue; // already live, or an unused card
    const r = start(o.id);
    results.push({ id: o.id, ...r });
  }
  return { ok: results.every((r) => r.ok), results };
}

function stopAll() {
  for (const o of settings.outputs) if (o.active || liveWin(o.id)) stop(o.id);
  return { ok: true };
}

// ── Identify displays ─────────────────────────────────────────────────────────
// Each monitor's number and name, large, on that monitor for ~2.5 s: frameless,
// click-through, always on top, never focused. Monitors carrying a live output are
// skipped: whatever is drawn there would be keyed straight into the programme.
let identifyWins = [];
let identifyTimer = null;
function closeIdentify() {
  clearTimeout(identifyTimer);
  identifyTimer = null;
  for (const w of identifyWins) if (!w.isDestroyed()) w.destroy();
  identifyWins = [];
}
function identify() {
  closeIdentify();
  const res = resolveAll();
  const onAir = new Set(settings.outputs.filter((o) => liveWin(o.id) && res.get(o.id)).map((o) => res.get(o.id).id));
  const skipped = [];
  for (const d of listDisplays()) {
    if (onAir.has(d.id)) { skipped.push(d.num); continue; }
    const W = Math.min(720, d.bounds.width), H = Math.min(420, d.bounds.height);
    const w = new BrowserWindow({
      x: Math.round(d.bounds.x + (d.bounds.width - W) / 2),
      y: Math.round(d.bounds.y + (d.bounds.height - H) / 2),
      width: W,
      height: H,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      title: 'Identify',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    w.setIgnoreMouseEvents(true);
    w.setAlwaysOnTop(true, 'screen-saver');
    w.once('ready-to-show', () => { if (!w.isDestroyed()) w.showInactive(); });
    w.loadFile(path.join(__dirname, 'identify.html'), {
      query: { n: String(d.num), name: d.name, size: `${d.bounds.width}×${d.bounds.height}${d.primary ? ' · main' : ''}` },
    }).catch(() => {});
    identifyWins.push(w);
  }
  identifyTimer = setTimeout(closeIdentify, 2500);
  return { ok: true, skipped };
}

function createControl() {
  control = new BrowserWindow({
    width: 680,
    height: 860,
    minWidth: 560,
    minHeight: 560,
    title: 'Cue Web Output',
    backgroundColor: '#0e1014',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  control.removeMenu();
  control.loadFile(path.join(__dirname, 'control.html'));
  control.on('closed', () => { control = null; app.quit(); });
}

app.on('second-instance', () => {
  if (control) { if (control.isMinimized()) control.restore(); control.focus(); }
});

app.whenReady().then(() => {
  loadSettings();
  ipcMain.handle('get', () => getState());
  ipcMain.handle('start', (_e, id, opts) => start(id, opts));
  ipcMain.handle('stop', (_e, id) => stop(id));
  ipcMain.handle('reload', (_e, id) => reload(id));
  ipcMain.handle('configure', (_e, id, opts) => configure(id, opts));
  ipcMain.handle('add', () => addOutput());
  ipcMain.handle('remove', (_e, id) => removeOutput(id));
  ipcMain.handle('start-all', () => startAll());
  ipcMain.handle('stop-all', () => stopAll());
  ipcMain.handle('identify', () => identify());
  ipcMain.handle('set-open-at-login', (_e, on) => {
    app.setLoginItemSettings({ openAtLogin: !!on });
    emit();
    return { ok: true };
  });

  createControl();

  // Re-open, on launch, every output that was live when last quit. One whose display
  // isn't plugged in yet waits for it (handled below) instead of failing.
  for (const o of settings.outputs) if (o.active) reopen(o.id);

  // A monitor dropping out and coming back (cable, sleep, ATEM power cycle), per output:
  // - its display gone: take that output down (but keep it `active`) rather than
  //   let Windows shove it onto another screen, usually the operator's;
  // - its display back (new id, maybe a new position): re-open on it, by label;
  // - any OTHER monitor added/removed: the output keeps its window, which is just
  //   re-fitted in place (fitToDisplay), immediately and again once settled.
  // Opening/closing waits for Windows to finish its burst of events.
  let displayTimer = null;
  const onDisplaysChanged = () => {
    fitAll();
    clearTimeout(displayTimer);
    displayTimer = setTimeout(() => {
      displayTimer = null;
      const res = resolveAll();
      for (const o of settings.outputs) {
        if (!o.active) continue;
        const target = res.get(o.id);
        if (!target) {
          if (liveWin(o.id)) closeWindow(o.id);
          rt(o.id).status = { live: true, loading: false, error: waitingMessage(o) };
          continue;
        }
        const w = liveWin(o.id);
        if (!w) { reopen(o.id); continue; }
        fitToDisplay(w, target);
        saveOutput(o.id, { display: core.describeDisplay(target) }); // keep tie-break bounds current
      }
      emit();
    }, 750);
  };
  screen.on('display-added', onDisplaysChanged);
  screen.on('display-removed', onDisplaysChanged);
  screen.on('display-metrics-changed', onDisplaysChanged);
  startWatchdog();
});

app.on('before-quit', () => {
  // Keep each output's `active` so it comes back on next launch.
  closeIdentify();
  for (const [id, r] of runtime) {
    clearRetry(id);
    const w = r.win;
    r.win = null;
    if (w && !w.isDestroyed()) w.destroy();
  }
});

app.on('window-all-closed', () => app.quit());
