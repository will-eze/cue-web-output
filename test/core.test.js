const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../src/core');

const B = (x, y, width = 1920, height = 1080) => ({ x, y, width, height });
const D = (id, label, bounds) => ({ id, label, bounds });

// ── URL normalising ──────────────────────────────────────────────────────────
test('normalizeUrl adds https:// and keeps http(s) only', () => {
  assert.equal(core.normalizeUrl('app.overlays.uno/output/abc'), 'https://app.overlays.uno/output/abc');
  assert.equal(core.normalizeUrl('  https://example.com  '), 'https://example.com/');
  assert.equal(core.normalizeUrl('http://192.168.1.20:8080/out?x=1'), 'http://192.168.1.20:8080/out?x=1');
  // host:port without a scheme is not a "localhost:" scheme; local servers get http
  assert.equal(core.normalizeUrl('localhost:4001/output/abc'), 'http://localhost:4001/output/abc');
  assert.equal(core.normalizeUrl('192.168.1.20/out'), 'http://192.168.1.20/out');
  assert.equal(core.normalizeUrl('overlays.local:8080'), 'https://overlays.local:8080/');
  assert.equal(core.normalizeUrl('mailto:someone@example.com'), null);
  assert.equal(core.normalizeUrl('HTTPS://Example.com/A'), 'https://example.com/A');
  assert.equal(core.normalizeUrl(''), null);
  assert.equal(core.normalizeUrl('   '), null);
  assert.equal(core.normalizeUrl(null), null);
  assert.equal(core.normalizeUrl('javascript:alert(1)'), null);
  assert.equal(core.normalizeUrl('file:///C:/x.html'), null);
  assert.equal(core.normalizeUrl('ftp://example.com'), null);
  assert.equal(core.normalizeUrl('https://exa mple.com'), null);
});

// ── Settings migration ───────────────────────────────────────────────────────
test('migrate: missing or empty settings give one blank output', () => {
  for (const raw of [null, undefined, {}, [], 'nonsense', 42]) {
    const { settings, migrated } = core.migrateSettings(raw);
    assert.equal(migrated, false);
    assert.equal(settings.version, core.SETTINGS_VERSION);
    assert.deepEqual(settings.outputs, [
      { id: 'o1', name: 'Output 1', url: '', display: null, bg: 'green', active: false, muted: true },
    ]);
  }
});

test('migrate: 1.0.0/1.0.1 bounds-only settings become output 1', () => {
  const raw = { url: 'https://app.overlays.uno/output/abc', displayBounds: B(1920, 0), bg: 'blue', active: true, muted: false };
  const { settings, migrated } = core.migrateSettings(raw);
  assert.equal(migrated, true);
  assert.equal(settings.outputs.length, 1);
  assert.deepEqual(settings.outputs[0], {
    id: 'o1', name: 'Output 1', url: raw.url,
    display: { label: null, bounds: B(1920, 0) }, bg: 'blue', active: true, muted: false,
  });
  assert.equal('displayBounds' in settings, false);
  assert.equal('url' in settings, false);
});

test('migrate: 1.0.2+ label settings become output 1 with nothing lost', () => {
  const raw = {
    url: 'https://overlays.example/output/1', display: { label: 'ATEM Mini', bounds: B(-1920, 0) },
    bg: 'page', active: false, muted: true,
  };
  const { settings, migrated } = core.migrateSettings(raw);
  assert.equal(migrated, true);
  assert.deepEqual(settings.outputs, [{
    id: 'o1', name: 'Output 1', url: raw.url,
    display: { label: 'ATEM Mini', bounds: B(-1920, 0) }, bg: 'page', active: false, muted: true,
  }]);
});

test('migrate: 1.0.x with both display and displayBounds keeps display', () => {
  const raw = { url: 'https://x.example/', display: { label: 'DELL', bounds: B(1920, 0) }, displayBounds: B(0, 0) };
  const o = core.migrateSettings(raw).settings.outputs[0];
  assert.deepEqual(o.display, { label: 'DELL', bounds: B(1920, 0) });
  assert.equal(o.bg, 'green'); // defaults for what 1.0.x never saved
  assert.equal(o.muted, true);
  assert.equal(o.active, false);
});

test('migrate: 1.0.x unknown bg and a label-only display', () => {
  const o = core.migrateSettings({ url: 'https://x.example/', bg: 'purple', display: { label: 'ATEM' } }).settings.outputs[0];
  assert.equal(o.bg, 'green');
  assert.deepEqual(o.display, { label: 'ATEM', bounds: null });
});

test('migrate: 1.1 settings pass through, ids made unique, bad entries cleaned', () => {
  const raw = {
    version: 2,
    outputs: [
      { id: 'o1', name: 'Main', url: 'https://a.example/', display: { label: 'DELL', bounds: B(0, 0) }, bg: 'black', active: true, muted: false },
      { id: 'o1', name: '', url: 'https://b.example/', display: null, bg: 'blue', active: false },
      null,
      { id: 'o7', name: '  Lower thirds  ', display: { label: '', bounds: { x: 'a' } } },
    ],
  };
  const { settings, migrated } = core.migrateSettings(raw);
  assert.equal(migrated, false);
  assert.deepEqual(settings.outputs.map((o) => o.id), ['o1', 'o2', 'o3', 'o7']);
  assert.deepEqual(settings.outputs.map((o) => o.name), ['Main', 'Output 1', 'Output 2', 'Lower thirds']);
  assert.equal(settings.outputs[0].active, true);
  assert.equal(settings.outputs[0].muted, false);
  assert.equal(settings.outputs[1].muted, true);
  assert.equal(settings.outputs[3].display, null);
  assert.equal(settings.outputs[3].url, '');
});

test('migrate: an empty outputs list gets one blank output', () => {
  assert.equal(core.migrateSettings({ version: 2, outputs: [] }).settings.outputs.length, 1);
});

test('nextOutputId and defaultName', () => {
  assert.equal(core.nextOutputId([]), 'o1');
  assert.equal(core.nextOutputId([{ id: 'o1' }, { id: 'o4' }]), 'o5');
  assert.equal(core.defaultName([{ name: 'Output 1' }, { name: 'Output 3' }]), 'Output 2');
  assert.equal(core.defaultName([{ name: 'Lower thirds' }]), 'Output 1');
});

// ── Display matching ─────────────────────────────────────────────────────────
test('findDisplay: by label, whatever the id and position', () => {
  const all = [D(1, 'Built-in', B(0, 0)), D(99, 'ATEM Mini', B(3840, 0))];
  assert.equal(core.findDisplay({ label: 'ATEM Mini', bounds: B(1920, 0) }, all).id, 99);
});

test('findDisplay: same label twice, tie-broken by bounds then size then position', () => {
  const all = [D(1, 'DELL', B(0, 0)), D(2, 'DELL', B(1920, 0)), D(3, 'DELL', B(3840, 0, 1280, 720))];
  assert.equal(core.findDisplay({ label: 'DELL', bounds: B(1920, 0) }, all).id, 2); // exact
  assert.equal(core.findDisplay({ label: 'DELL', bounds: B(3000, 0) }, all).id, 2); // same size, nearest
  assert.equal(core.findDisplay({ label: 'DELL', bounds: B(3800, 0, 1280, 720) }, all).id, 3); // only one that size
  assert.equal(core.findDisplay({ label: 'DELL', bounds: null }, all).id, 1);
});

test('findDisplay: label missing waits (null) unless a display sits at the exact bounds', () => {
  const all = [D(1, 'Built-in', B(0, 0)), D(2, 'DELL', B(1920, 0))];
  assert.equal(core.findDisplay({ label: 'ATEM Mini', bounds: B(3840, 0) }, all), null);
  assert.equal(core.findDisplay({ label: 'ATEM Mini', bounds: B(1920, 0) }, all).id, 2); // 1.0.3 behaviour kept
  assert.equal(core.findDisplay({ label: null, bounds: B(1920, 0) }, all).id, 2);
  assert.equal(core.findDisplay({ label: null, bounds: B(5000, 0) }, all), null);
  assert.equal(core.findDisplay(null, all), null);
});

test('findDisplay: monitor renumbered (new id, new position) is still found by label', () => {
  const before = { label: 'ATEM Mini', bounds: B(3840, 0) };
  const after = [D(10, 'Built-in', B(0, 0)), D(11, 'ATEM Mini', B(1920, 0))];
  assert.equal(core.findDisplay(before, after).id, 11);
});

test('resolveDisplays: two identical monitors renumbered keep their own outputs', () => {
  // Outputs saved on DELL@1920 and DELL@3840; a monitor on the left was removed, so
  // Windows moved both 1920 to the left. Nearest-position alone would put both on @1920.
  const targets = [{ label: 'DELL', bounds: B(1920, 0) }, { label: 'DELL', bounds: B(3840, 0) }];
  const all = [D(1, 'Built-in', B(-1920, 0)), D(5, 'DELL', B(0, 0)), D(6, 'DELL', B(1920, 0))];
  const r = core.resolveDisplays(targets, all);
  assert.deepEqual(r.map((d) => d.id), [5, 6]);
});

test('resolveDisplays: identical monitors in place match exactly', () => {
  const targets = [{ label: 'DELL', bounds: B(3840, 0) }, { label: 'DELL', bounds: B(1920, 0) }];
  const all = [D(5, 'DELL', B(1920, 0)), D(6, 'DELL', B(3840, 0))];
  assert.deepEqual(core.resolveDisplays(targets, all).map((d) => d.id), [6, 5]);
});

test('resolveDisplays: one of two identical monitors unplugged, the other output waits', () => {
  const targets = [{ label: 'DELL', bounds: B(1920, 0) }, { label: 'DELL', bounds: B(3840, 0) }];
  const all = [D(1, 'Built-in', B(0, 0)), D(6, 'DELL', B(3840, 0))];
  const r = core.resolveDisplays(targets, all);
  assert.equal(r[0], null);
  assert.equal(r[1].id, 6);
});

test('resolveDisplays: a missing monitor does not fall back onto one another output has by name', () => {
  // ATEM (output 2) unplugged; the DELL (output 1) was renumbered onto the ATEM's old rect.
  const targets = [{ label: 'DELL', bounds: B(3840, 0) }, { label: 'ATEM Mini', bounds: B(1920, 0) }];
  const all = [D(1, 'Built-in', B(0, 0)), D(2, 'DELL', B(1920, 0))];
  const r = core.resolveDisplays(targets, all);
  assert.equal(r[0].id, 2);
  assert.equal(r[1], null);
});

test('resolveDisplays: identical targets share a result; null targets stay null', () => {
  const t = { label: 'DELL', bounds: B(1920, 0) };
  const all = [D(2, 'DELL', B(1920, 0))];
  const r = core.resolveDisplays([t, { ...t, bounds: { ...t.bounds } }, null], all);
  assert.equal(r[0].id, 2);
  assert.equal(r[1].id, 2);
  assert.equal(r[2], null);
});

test('resolveOutputs: live outputs jointly, stopped ones on their own', () => {
  const all = [D(5, 'DELL', B(0, 0)), D(6, 'DELL', B(1920, 0))];
  const outputs = [
    { id: 'o1', active: true, display: { label: 'DELL', bounds: B(1920, 0) } },
    { id: 'o2', active: true, display: { label: 'DELL', bounds: B(3840, 0) } },
    { id: 'o3', active: false, display: { label: 'DELL', bounds: B(3840, 0) } },
    { id: 'o4', active: false, display: null },
  ];
  const r = core.resolveOutputs(outputs, all);
  assert.equal(r.get('o1').id, 5); // renumbered pair, kept in order
  assert.equal(r.get('o2').id, 6);
  assert.equal(r.get('o3').id, 6); // nearest on its own
  assert.equal(r.get('o4'), null);
});

// ── Display listing and free display ─────────────────────────────────────────
test('listDisplays: numbered left to right, names filled in', () => {
  const list = core.listDisplays([D(7, 'ATEM Mini', B(1920, 0)), D(3, '', B(0, 0)), D(9, 'DELL', B(-1920, 0))], 3);
  assert.deepEqual(list.map((d) => [d.id, d.num, d.name, d.label, d.primary]), [
    [9, 1, 'DELL', 'DELL', false],
    [3, 2, 'Display 2', null, true],
    [7, 3, 'ATEM Mini', 'ATEM Mini', false],
  ]);
});

test('freeDisplay: an unused non-main screen first, then the main one, else none', () => {
  const displays = core.listDisplays([D(1, 'Main', B(0, 0)), D(2, 'A', B(1920, 0)), D(3, 'B', B(3840, 0))], 1);
  assert.equal(core.freeDisplay(displays, []).id, 2);
  assert.equal(core.freeDisplay(displays, [2]).id, 3);
  assert.equal(core.freeDisplay(displays, [2, 3]).id, 1);
  assert.equal(core.freeDisplay(displays, [1, 2, 3]), null);
  assert.equal(core.freeDisplay([], []), null);
});
