const $ = (id) => document.getElementById(id);
const api = window.webOutput;
// Display options are keyed by the display's id for this listing only. What gets
// saved is the display's label + bounds (main matches by label, so it survives a replug).
const MISSING = 'missing';

let state = null;
const cards = new Map(); // output id -> card (its elements + what the operator is editing)

function cardFor(id) {
  if (cards.has(id)) return cards.get(id);
  const el = $('card').content.firstElementChild.cloneNode(true);
  const q = (s) => el.querySelector(s);
  const c = {
    id, el,
    dot: q('.dot'), name: q('.name'), status: q('.status'), remove: q('.remove'),
    url: q('.url'), display: q('.display'), bgs: [...el.querySelectorAll('.seg button')],
    muted: q('.muted'), go: q('.go'), reload: q('.reload'), stop: q('.stop'), error: q('.error'),
    urlTouched: false, displayTouched: false, optionsKey: '',
  };
  wire(c);
  cards.set(id, c);
  return c;
}

const outputOf = (c) => state?.outputs.find((o) => o.id === c.id);
const isOn = (o) => !!(o && (o.live || o.active));

function wire(c) {
  c.go.addEventListener('click', async () => {
    const o = outputOf(c);
    c.error.textContent = '';
    const r = await api.start(c.id, { url: c.url.value, displayId: selectedDisplayId(c), bg: o?.bg });
    if (!r?.ok) { c.error.textContent = r?.error || 'Could not open the output.'; return; }
    c.urlTouched = false;
    c.displayTouched = false;
    render(await api.get());
  });
  c.stop.addEventListener('click', async () => {
    c.error.textContent = '';
    c.urlTouched = false;
    c.displayTouched = false;
    await api.stop(c.id);
  });
  c.reload.addEventListener('click', () => api.reload(c.id));
  c.url.addEventListener('input', () => { c.urlTouched = true; updateGo(c); });
  // Paste + Enter takes the output live (or updates it if it already is).
  c.url.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !c.go.disabled) c.go.click(); });
  c.display.addEventListener('change', async () => {
    const o = outputOf(c);
    const id = selectedDisplayId(c);
    if (!isOn(o) && id !== undefined) {
      // Stopped: save the choice now. Live: wait for Update Output (it checks for clashes).
      const r = await api.configure(c.id, { displayId: id });
      c.error.textContent = r?.ok ? '' : r?.error || '';
      return;
    }
    c.displayTouched = true;
    updateGo(c);
  });
  for (const b of c.bgs) b.addEventListener('click', () => api.configure(c.id, { bg: b.dataset.bg }));
  c.muted.addEventListener('change', () => api.configure(c.id, { muted: c.muted.checked }));
  c.name.addEventListener('change', () => api.configure(c.id, { name: c.name.value }));
  c.name.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') c.name.blur(); });
  c.remove.addEventListener('click', async () => {
    const r = await api.remove(c.id);
    if (!r?.ok) c.error.textContent = r?.error || 'Could not remove this output.';
  });
}

// The display id selected in a card's picker (a number, as main sent it), or undefined.
function selectedDisplayId(c) {
  const d = state?.displays.find((x) => String(x.id) === c.display.value);
  return d ? d.id : undefined;
}

function renderDisplays(c, o) {
  const sel = c.display;
  const opts = state.displays.map((d) => {
    const others = d.liveOutputs.filter((x) => x.id !== o.id).map((x) => x.name);
    return {
      value: String(d.id),
      text: `${d.num}: ${d.name} — ${d.bounds.width}×${d.bounds.height}${d.primary ? ' (main)' : ''}` +
        (others.length ? ` · ${others.join(', ')} live` : ''),
    };
  });
  // The saved display is unplugged: keep showing it so the choice isn't silently lost.
  if (o.displayId == null && o.displayChosen) {
    opts.push({ value: MISSING, text: `${o.displayLabel || 'Saved display'} — not connected`, disabled: true });
  }
  if (o.displayId == null && !o.displayChosen && o.suggestedDisplayId == null) {
    opts.unshift({ value: '', text: 'Choose a display…', disabled: true });
  }
  const key = JSON.stringify(opts);
  const prev = sel.value;
  if (key !== c.optionsKey) {
    // Rebuild only when something changed, so an open dropdown isn't closed under the operator.
    c.optionsKey = key;
    sel.innerHTML = '';
    for (const x of opts) {
      const el = document.createElement('option');
      el.value = x.value;
      el.textContent = x.text;
      if (x.disabled) el.disabled = true;
      sel.appendChild(el);
    }
  }
  const saved = o.displayId != null ? String(o.displayId)
    : o.displayChosen ? MISSING
    : o.suggestedDisplayId != null ? String(o.suggestedDisplayId) : '';
  const want = c.displayTouched ? prev : saved;
  if (opts.some((x) => x.value === want)) sel.value = want;
  else { c.displayTouched = false; sel.value = saved; }
}

function updateGo(c) {
  const o = outputOf(c);
  if (!o) return;
  const live = !!o.live;
  const url = c.url.value.trim();
  const dirty = live && (
    (url && url !== o.url) ||
    (selectedDisplayId(c) !== undefined && c.display.value !== String(o.displayId))
  );
  c.go.textContent = !live ? 'Go Live' : dirty ? 'Update Output' : 'Live';
  c.go.classList.toggle('update', !!dirty);
  c.go.disabled = live && !dirty;
}

function renderCard(c, o) {
  if (document.activeElement !== c.name) c.name.value = o.name;
  if (!c.urlTouched) c.url.value = o.url || '';
  renderDisplays(c, o);
  for (const b of c.bgs) b.classList.toggle('on', b.dataset.bg === o.bg);
  c.muted.checked = !!o.muted;

  const live = !!o.live;
  c.el.classList.toggle('is-live', live && !o.error);
  c.dot.className = 'dot' + (live ? (o.error ? ' err' : ' live') : '');
  const status = !live ? 'Off' : o.error ? o.error : o.loading ? 'Loading…' : 'Live';
  c.status.textContent = status;
  c.status.title = status;
  c.stop.disabled = !isOn(o);
  c.reload.disabled = !live;
  c.remove.disabled = isOn(o) || state.outputs.length <= 1;
  c.remove.title = isOn(o) ? 'Stop this output before removing it'
    : state.outputs.length <= 1 ? 'There has to be at least one output' : 'Remove this output';
  updateGo(c);
}

function render(s) {
  state = s;
  const list = $('outputs');
  const ids = new Set(s.outputs.map((o) => o.id));
  for (const [id, c] of cards) if (!ids.has(id)) { c.el.remove(); cards.delete(id); }
  s.outputs.forEach((o, i) => {
    const c = cardFor(o.id);
    if (list.children[i] !== c.el) list.insertBefore(c.el, list.children[i] || null);
    renderCard(c, o);
  });

  const live = s.outputs.filter((o) => o.live).length;
  $('summary').textContent = live ? `${live} of ${s.outputs.length} live` : 'Off';
  $('startAll').disabled = !s.outputs.some((o) => !isOn(o) && o.url);
  $('stopAll').disabled = !s.outputs.some(isOn);
  $('login').checked = !!s.openAtLogin;
}

let messageTimer = null;
function message(text, isError = false) {
  clearTimeout(messageTimer);
  $('message').textContent = text;
  $('message').className = isError ? 'err' : '';
  if (text) messageTimer = setTimeout(() => message(''), 4000);
}

$('add').addEventListener('click', async () => {
  const r = await api.add();
  if (!r?.ok) return message(r?.error || 'Could not add an output.', true);
  render(await api.get());
  cards.get(r.id)?.url.focus();
});
$('startAll').addEventListener('click', async () => {
  message('');
  const r = await api.startAll();
  for (const x of r?.results || []) {
    const c = cards.get(x.id);
    if (!c) continue;
    c.error.textContent = x.ok ? '' : x.error || 'Could not open the output.';
    if (x.ok) { c.urlTouched = false; c.displayTouched = false; }
  }
  render(await api.get());
});
$('stopAll').addEventListener('click', async () => {
  message('');
  for (const c of cards.values()) { c.error.textContent = ''; c.urlTouched = false; c.displayTouched = false; }
  await api.stopAll();
});
$('identify').addEventListener('click', async () => {
  const r = await api.identify();
  const skipped = r?.skipped || [];
  message(skipped.length
    ? `Display ${skipped.join(', ')} ${skipped.length > 1 ? 'have' : 'has'} a live output, so ${skipped.length > 1 ? 'they were' : 'it was'} skipped (nothing goes on air).`
    : 'Each display shows its number and name for a moment.');
});
$('login').addEventListener('change', (e) => api.setOpenAtLogin(e.target.checked));

api.onState(render);
api.get().then(render);
