/* Today — a minimalist to-do PWA. Plain JavaScript, no build step. */
(() => {
'use strict';

const CFG = window.TODO_CONFIG || {};
const STATE_KEY = 'today.state.v1';
const DEVICE_KEY = 'today.device.v1';
const DAY = 864e5;
const HORIZON_DAYS = 14;   // how far ahead reminders are scheduled on the server
const KEEP_DONE_DAYS = 60; // completed tasks are cleaned up after this (stats are kept)

// ---------------------------------------------------------------- utilities
const $ = (s, el = document) => el.querySelector(s);
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseYmd = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parseYmd(s); d.setDate(d.getDate() + n); return ymd(d); };
const todayStr = () => ymd(new Date());
const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
const uid = () => hex(8);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fireAt = (date, time) => { const [h, m] = time.split(':').map(Number); const d = parseYmd(date); d.setHours(h, m, 0, 0); return d.getTime(); };
const fmtTime = (t) => { const [h, m] = t.split(':').map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); };
function fmtDate(s) {
  if (!s) return 'Someday';
  const t = todayStr();
  if (s === t) return 'Today';
  if (s === addDays(t, 1)) return 'Tomorrow';
  if (s === addDays(t, -1)) return 'Yesterday';
  return parseYmd(s).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}
const REPEAT = { daily: 'Every day', weekdays: 'Weekdays', weekly: 'Every week' };
function hashStr(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = (h * 33 ^ s.charCodeAt(i)) >>> 0; return h.toString(36) + s.length; }
function b64uEncode(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function b64uDecode(str) { const s = str.replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(s + '==='.slice((s.length + 3) % 4)); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); }
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// ---------------------------------------------------------------- state
function normalize(s) {
  s = s && typeof s === 'object' ? s : {};
  return {
    tasks: Array.isArray(s.tasks) ? s.tasks.filter((t) => t && typeof t.id === 'string' && typeof t.title === 'string') : [],
    doneLog: s.doneLog && typeof s.doneLog === 'object' ? s.doneLog : {},
    settings: Object.assign({ theme: 'dark' }, s.settings || {}),
    log: Array.isArray(s.log) ? s.log : [],
    updatedAt: Number(s.updatedAt) || 0,
  };
}
function readJSON(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }

let S = normalize(readJSON(STATE_KEY));               // synced data
const D = Object.assign({                              // this device only
  userId: '', secret: '', workerUrl: '', remHash: '', dirty: false,
  lastSync: 0, syncError: '', subEndpoint: '', subPostedAt: 0, vapidKey: '', hintShown: false, tzSent: '',
}, readJSON(DEVICE_KEY) || {});
if (!D.userId || !D.secret) { D.userId = hex(8); D.secret = hex(16); }

const persist = () => localStorage.setItem(STATE_KEY, JSON.stringify(S));
const saveDevice = () => localStorage.setItem(DEVICE_KEY, JSON.stringify(D));
const find = (id) => S.tasks.find((t) => t.id === id);
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || '';

/** Activity history: what was added, for when, and what happened to it. */
function logEvent(type, t, extra = {}) {
  S.log.push({ at: extra.at || Date.now(), type, title: t.title, date: t.date || null, time: t.time || null, repeat: t.repeat || null, src: extra.src });
  if (S.log.length > 1000) S.log.splice(0, S.log.length - 1000);
}
const maxOrder = () => S.tasks.reduce((m, t) => Math.max(m, t.order || 0), 0);

/** Save a change: store locally, mark for sync, redraw. */
function commit() {
  S.updatedAt = Date.now();
  persist();
  D.dirty = true;
  saveDevice();
  scheduleSync();
  render();
}

/** Move unfinished past tasks to today and clean up old completed ones. */
function rollover() {
  const t = todayStr();
  const cutoff = Date.now() - KEEP_DONE_DAYS * DAY;
  let changed = false;
  const n = S.tasks.length;
  S.tasks = S.tasks.filter((x) => !(x.done && x.doneAt && x.doneAt < cutoff));
  if (S.tasks.length !== n) changed = true;
  for (const x of S.tasks) {
    if (!x.done && x.date && x.date < t) { x.date = t; x.updatedAt = Date.now(); changed = true; }
  }
  return changed;
}

function matchesRepeat(t, date) {
  const wd = parseYmd(date).getDay();
  if (t.repeat === 'daily') return true;
  if (t.repeat === 'weekdays') return wd >= 1 && wd <= 5;
  if (t.repeat === 'weekly') return wd === (t.repeatDay ?? parseYmd(t.date).getDay());
  return false;
}
function nextOccurrence(t) {
  const today = todayStr();
  let d = addDays(t.date && t.date > today ? t.date : today, 1);
  for (let i = 0; i < 8 && !matchesRepeat(t, d); i++) d = addDays(d, 1);
  return d;
}

// ---------------------------------------------------------------- actions
function addTask({ title, date, time, repeat }) {
  if (!date) { time = null; repeat = null; }
  const now = Date.now();
  const t = {
    id: uid(), title, date: date || null, time: time || null, repeat: repeat || null,
    repeatDay: repeat === 'weekly' ? parseYmd(date).getDay() : null,
    seriesId: repeat ? uid() : null, nextId: null,
    done: false, doneAt: null, order: maxOrder() + 1, createdAt: now, updatedAt: now,
  };
  S.tasks.push(t);
  logEvent('add', t);
  commit();
  if (t.time && !D.hintShown && pushInfo().can) {
    D.hintShown = true; saveDevice();
    toast('Want a notification at that time?', 'Turn on', () => setView('settings'));
  }
}

function toggle(id) {
  const t = find(id);
  if (!t) return;
  const now = Date.now();
  if (!t.done) {
    t.done = true; t.doneAt = now;
    logEvent('done', t);
    const d = todayStr();
    S.doneLog[d] = (S.doneLog[d] || 0) + 1;
    if (t.repeat && t.date && !t.nextId) {
      const next = { ...t, id: uid(), date: nextOccurrence(t), done: false, doneAt: null, nextId: null, order: maxOrder() + 1, createdAt: now, updatedAt: now };
      S.tasks.push(next);
      t.nextId = next.id;
    }
  } else {
    const d = ymd(new Date(t.doneAt || now));
    if (S.doneLog[d]) { S.doneLog[d]--; if (!S.doneLog[d]) delete S.doneLog[d]; }
    t.done = false; t.doneAt = null;
    logEvent('undone', t);
    if (t.nextId) {
      const next = find(t.nextId);
      if (next && !next.done) S.tasks = S.tasks.filter((x) => x !== next);
      t.nextId = null;
    }
    if (t.date && t.date < todayStr()) t.date = todayStr();
  }
  t.updatedAt = now;
  commit();
}

function removeTask(id) {
  const before = JSON.stringify(S.tasks);
  const gone = find(id);
  S.tasks = S.tasks.filter((t) => t.id !== id);
  if (gone) logEvent('delete', gone);
  commit();
  toast('Task deleted', 'Undo', () => { S.tasks = JSON.parse(before); if (gone) logEvent('restore', gone); commit(); });
}

// ---------------------------------------------------------------- reminders & calendar
/** All notifications to schedule in the next HORIZON_DAYS, as absolute times. */
function computeReminders() {
  const now = Date.now();
  const t0 = todayStr();
  const end = addDays(t0, HORIZON_DAYS);
  const out = new Map();
  for (const t of S.tasks) {
    if (t.done || !t.date || !t.time) continue;
    const dates = [t.date];
    if (t.repeat) for (let d = t.date > t0 ? t.date : t0; d <= end; d = addDays(d, 1)) if (matchesRepeat(t, d)) dates.push(d);
    for (const d of dates) {
      if (d > end) continue;
      const at = fireAt(d, t.time);
      if (at < now - 60_000) continue;
      const id = `${t.seriesId || t.id}:${d}`;
      if (!out.has(id)) out.set(id, { id, at, title: t.title, body: fmtTime(t.time) + (t.repeat ? ' · ' + REPEAT[t.repeat] : '') });
    }
  }
  return [...out.values()].sort((a, b) => a.at - b.at).slice(0, 300);
}

function buildICS(t) {
  const start = new Date(fireAt(t.date, t.time));
  const end = new Date(+start + 30 * 60_000);
  const utc = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const local = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}00`;
  const tx = (s) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Today PWA//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT', `UID:${t.seriesId || t.id}-${t.date}@today-pwa`, `DTSTAMP:${utc(new Date())}`];
  if (t.repeat && tz) {
    L.push(`DTSTART;TZID=${tz}:${local(start)}`, `DTEND;TZID=${tz}:${local(end)}`,
      'RRULE:' + { daily: 'FREQ=DAILY', weekdays: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', weekly: 'FREQ=WEEKLY' }[t.repeat]);
  } else {
    L.push(`DTSTART:${utc(start)}`, `DTEND:${utc(end)}`);
  }
  L.push(`SUMMARY:${tx(t.title)}`, 'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${tx(t.title)}`, 'TRIGGER:-PT0M',
    'END:VALARM', 'END:VEVENT', 'END:VCALENDAR');
  // Fold long lines (RFC 5545).
  return L.map((l) => l.length <= 74 ? l : l.match(/.{1,73}/g).join('\r\n ')).join('\r\n') + '\r\n';
}

function openCalendar(t) {
  if (!t || !t.date || !t.time) return;
  const ics = buildICS(t);
  const base = workerUrl();
  if (base && navigator.onLine) {
    // Served by the Worker as text/calendar, so iOS shows its "Add to Calendar" screen.
    const url = `${base}/ics?d=${b64uEncode(new TextEncoder().encode(ics))}`;
    if (!window.open(url, '_blank')) location.href = url;
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([ics], { type: 'text/calendar' }));
  a.download = (t.title.replace(/[^\w -]+/g, '').trim().slice(0, 40) || 'task') + '.ics';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

// ---------------------------------------------------------------- sync
const workerUrl = () => (D.workerUrl || CFG.workerUrl || '').trim().replace(/\/+$/, '');

async function api(path, { method = 'GET', body } = {}) {
  const base = workerUrl();
  if (!base) throw new Error('No sync server set');
  const res = await fetch(base + path, {
    method,
    headers: Object.assign({ Authorization: `Bearer ${D.userId}.${D.secret}` }, body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  return { status: res.status, ok: res.ok, data };
}

function adopt(state, updatedAt) {
  S = normalize(state);
  S.updatedAt = updatedAt;
  if (rollover()) { S.updatedAt = Date.now(); D.dirty = true; }
  persist();
  applyTheme();
  render();
}

/** Tasks added by voice (Siri Shortcut) arrive here through the server. */
function mergeInbox(items) {
  let added = 0;
  for (const it of items) {
    if (!it || typeof it.id !== 'string' || typeof it.title !== 'string' || find(it.id)) continue;
    const t = {
      id: it.id, title: it.title.slice(0, 200), date: it.date || null, time: it.date ? it.time || null : null,
      repeat: null, repeatDay: null, seriesId: null, nextId: null, done: false, doneAt: null,
      order: maxOrder() + 1, createdAt: it.createdAt || Date.now(), updatedAt: Date.now(),
    };
    S.tasks.push(t);
    logEvent('add', t, { at: t.createdAt, src: it.source || 'siri' });
    added++;
  }
  if (!added) return;
  rollover();
  S.updatedAt = Date.now();
  persist();
  D.dirty = true;
  render();
  toast(added === 1 ? 'Added 1 task from Siri' : `Added ${added} tasks from Siri`);
}

let syncTimer = null, syncing = false, syncAgain = false;
function scheduleSync(delay = 1200) { clearTimeout(syncTimer); syncTimer = setTimeout(() => sync(), delay); }

async function sync({ pull = false } = {}) {
  if (!workerUrl() || !navigator.onLine) { updateSyncStatus(); return; }
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  try {
    if (pull) {
      const r = await api('/api/sync');
      if (r.ok && r.data && r.data.state && r.data.updatedAt > S.updatedAt) adopt(r.data.state, r.data.updatedAt);
      else if (!r.ok && r.status !== 404) throw new Error(r.data && r.data.error || `Server error ${r.status}`);
    }
    const ib = await api('/api/inbox');
    if (ib.ok && ib.data && Array.isArray(ib.data.items) && ib.data.items.length) {
      mergeInbox(ib.data.items);
      await api('/api/inbox/ack', { method: 'POST', body: { ids: ib.data.items.map((x) => x.id) } });
    }
    const reminders = computeReminders();
    const hash = hashStr(JSON.stringify(reminders));
    if (D.dirty || hash !== D.remHash || D.tzSent !== TZ) {
      const body = { updatedAt: S.updatedAt, tz: TZ };
      if (D.dirty) body.state = S;
      if (hash !== D.remHash) body.reminders = reminders;
      const r = await api('/api/sync', { method: 'PUT', body });
      if (r.status === 409 && r.data && r.data.state) {
        adopt(r.data.state, r.data.updatedAt);
        D.remHash = '';
        syncAgain = true;
      } else if (r.ok) {
        D.dirty = false;
        D.tzSent = TZ;
        if (body.reminders) D.remHash = hash;
      } else {
        throw new Error(r.data && r.data.error || `Server error ${r.status}`);
      }
    }
    D.lastSync = Date.now();
    D.syncError = '';
  } catch (e) {
    D.syncError = e.message || String(e);
  } finally {
    saveDevice();
    syncing = false;
    updateSyncStatus();
    if (syncAgain) { syncAgain = false; scheduleSync(300); }
  }
}

// ---------------------------------------------------------------- push
function pushInfo() {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  if (!supported) {
    return { text: isIOS() && !isStandalone()
      ? 'On iPhone, notifications only work in the installed app. In Safari tap Share → Add to Home Screen, then open Today from your Home Screen.'
      : 'This browser does not support push notifications.' };
  }
  if (!workerUrl()) return { text: 'Add your sync server address below first.' };
  if (Notification.permission === 'denied') return { text: 'Notifications are blocked. Turn them on in iPhone Settings → Notifications → Today.', err: true };
  if (Notification.permission === 'granted' && D.subEndpoint) return { text: 'On. Timed tasks notify you at their time, even when the app is closed.', on: true };
  return { text: 'Get a notification when a timed task is due.', can: true };
}

async function subscribePush() {
  const reg = await navigator.serviceWorker.ready;
  const res = await fetch(workerUrl() + '/api/vapid');
  if (!res.ok) throw new Error('Could not reach the sync server');
  const { publicKey } = await res.json();
  let sub = await reg.pushManager.getSubscription();
  if (sub && D.vapidKey && D.vapidKey !== publicKey) { await sub.unsubscribe(); sub = null; }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uDecode(publicKey) });
  const r = await api('/api/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
  if (!r.ok) throw new Error(r.data && r.data.error || 'Could not save subscription');
  Object.assign(D, { subEndpoint: sub.endpoint, vapidKey: publicKey, subPostedAt: Date.now(), remHash: '' });
  saveDevice();
  sync();
}

function enablePush() {
  // requestPermission must run straight from the tap on iOS.
  Notification.requestPermission().then(async (perm) => {
    if (perm !== 'granted') { render(); return; }
    try { await subscribePush(); toast('Reminders are on'); } catch (e) { toast(e.message || 'Could not turn on reminders'); }
    render();
  });
}

/** Quietly keep the push subscription fresh on each launch. */
async function refreshPush() {
  if (!('PushManager' in window) || !('Notification' in window) || Notification.permission !== 'granted' || !workerUrl()) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (!sub || sub.endpoint !== D.subEndpoint || Date.now() - D.subPostedAt > DAY) await subscribePush();
  } catch { /* try again next launch */ }
}

// ---------------------------------------------------------------- views
const main = $('#main');
let view = 'today';
const TITLES = { today: 'Today', tomorrow: 'Tomorrow', someday: 'Someday', stats: 'Stats', settings: 'Settings' };

const ICON_CAL = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4M12 13v5M9.5 15.5h5"/></svg>';
const ICON_MIC = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><rect x="9" y="3" width="6" height="11.5" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>';
const ICON_GRIP = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 8h14M5 12h14M5 16h14"/></svg>';

function setView(v) {
  view = v;
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('active', b.dataset.view === v);
  $('#settings-btn').classList.toggle('active', v === 'settings');
  const listView = v === 'today' || v === 'tomorrow' || v === 'someday';
  main.innerHTML = (listView ? addFormHTML(v) : '') + '<div id="content"></div>';
  if (listView) wireAddForm(v);
  render();
  main.scrollTop = 0;
}

function render() {
  updateHeader();
  const c = $('#content');
  if (!c) return;
  if (view === 'stats') c.innerHTML = statsHTML();
  else if (view === 'settings') { c.innerHTML = settingsHTML(); wireSettings(); }
  else c.innerHTML = listHTML(view);
}

function updateHeader() {
  $('#title').textContent = TITLES[view];
  const t0 = todayStr();
  let sub = '';
  if (view === 'today' || view === 'tomorrow') {
    const d = view === 'today' ? t0 : addDays(t0, 1);
    const left = S.tasks.filter((t) => t.date === d && !t.done).length;
    sub = parseYmd(d).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }) + (left ? ` · ${left} left` : '');
  } else if (view === 'someday') {
    const n = S.tasks.filter((t) => !t.date && !t.done).length;
    sub = n ? `${n} ${n === 1 ? 'task' : 'tasks'}` : '';
  }
  $('#subtitle').textContent = sub;
  document.title = TITLES[view] === 'Today' ? 'Today' : `${TITLES[view]} · Today`;
}

function sortGroups(tasks) {
  const open = tasks.filter((t) => !t.done);
  return {
    timed: open.filter((t) => t.time).sort((a, b) => a.time.localeCompare(b.time) || a.order - b.order),
    untimed: open.filter((t) => !t.time).sort((a, b) => a.order - b.order),
    done: tasks.filter((t) => t.done).sort((a, b) => (a.doneAt || 0) - (b.doneAt || 0)),
  };
}

function rowHTML(t, { drag = false, showDate = false } = {}) {
  const meta = [];
  if (t.time && t.date) meta.push(`<span class="time">${fmtTime(t.time)}</span>`);
  if (showDate) meta.push(esc(fmtDate(t.date)));
  if (t.repeat) meta.push('↻ ' + REPEAT[t.repeat]);
  return `<li class="task${t.done ? ' done' : ''}" data-id="${t.id}"${drag ? ' data-drag' : ''}>
    <div class="swipe-bg"><span class="sb-edit">Edit</span><span class="sb-del">Delete</span></div>
    <div class="row">
      <span class="check"></span>
      <div class="body"><div class="title">${esc(t.title)}</div>${meta.length ? `<div class="meta">${meta.join(' · ')}</div>` : ''}</div>
      ${t.time && t.date && !t.done ? `<button class="cal" data-act="cal" aria-label="Add to Calendar">${ICON_CAL}</button>` : ''}
      ${drag ? `<span class="handle" aria-label="Drag to reorder">${ICON_GRIP}</span>` : ''}
    </div></li>`;
}

function listBlock(tasks, opts = {}) {
  const g = sortGroups(tasks);
  const canDrag = g.untimed.length > 1;
  let html = `<ul class="list">${g.timed.map((t) => rowHTML(t, opts)).join('')}${g.untimed.map((t) => rowHTML(t, { ...opts, drag: canDrag })).join('')}</ul>`;
  if (g.done.length) html += `<h3 class="sec">Done · ${g.done.length}</h3><ul class="list">${g.done.map((t) => rowHTML(t, opts)).join('')}</ul>`;
  return html;
}

function listHTML(v) {
  const t0 = todayStr(), t1 = addDays(t0, 1);
  const tasks = S.tasks.filter((t) => (v === 'today' ? t.date === t0 : v === 'tomorrow' ? t.date === t1 : !t.date));
  let html = '';
  if (!tasks.length) {
    const big = { today: 'Nothing for today.', tomorrow: 'Nothing planned for tomorrow.', someday: 'No someday tasks.' }[v];
    html += `<div class="empty"><div class="big">${big}</div><div class="hint">Tap a task to complete it<br>Swipe left to delete · swipe right or hold to edit<br>Drag ≡ to reorder</div></div>`;
  } else {
    html += listBlock(tasks);
  }
  if (v === 'tomorrow') {
    const later = S.tasks.filter((t) => t.date && t.date > t1 && !t.done);
    const dates = [...new Set(later.map((t) => t.date))].sort();
    for (const d of dates) html += `<h3 class="sec">${esc(fmtDate(d))}</h3>` + listBlock(later.filter((t) => t.date === d));
  }
  return html;
}

// ---- add form
function addFormHTML(v) {
  return `<form class="add" id="add" autocomplete="off">
    <div class="title-wrap">
      <input class="title-in" id="add-title" placeholder="${v === 'someday' ? 'Add to Someday' : 'Add a task'}" maxlength="200" enterkeyhint="done" aria-label="New task">
      <button type="button" class="mic" id="add-mic" aria-label="Add by voice">${ICON_MIC}</button>
    </div>
    <div class="hint-line" id="add-hint" hidden></div>
    <div class="opts">
      <span class="chip" id="chip-time"><span class="lbl">Time</span><input type="time" id="add-time" aria-label="Time"><button type="button" class="x" data-clear="add-time" aria-label="Clear time">×</button></span>
      <span class="chip" id="chip-date"><span class="lbl">Date</span><input type="date" id="add-date" aria-label="Date"><button type="button" class="x" data-clear="add-date" aria-label="Clear date">×</button></span>
      <span class="chip" id="chip-rep"><span class="lbl">Repeat</span><select id="add-rep" aria-label="Repeat"><option value="">Never</option><option value="daily">Every day</option><option value="weekdays">Weekdays</option><option value="weekly">Every week</option></select></span>
      <button class="add-btn" type="submit">Add</button>
    </div>
  </form>`;
}

/**
 * Understands what you type or say:
 * "Call mom tomorrow at 5pm", "Dinner at 8", "Pay rent on Monday at 10am",
 * "Take pills in 30 minutes", "Lunch at noon", "Read a book someday".
 * Returns { title, date, time, someday, found } — date is null if none was said.
 */
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
function parseQuick(text, now = new Date()) {
  let s = ` ${String(text).replace(/\s+/g, ' ').trim()} `;
  const today = ymd(now);
  let date = null, time = null, someday = false, relMin = 0, ambiguous = false, found = false;
  const take = (re, fn) => {
    const m = s.match(re);
    if (!m) return false;
    s = `${s.slice(0, m.index)} ${s.slice(m.index + m[0].length)}`;
    fn(m);
    found = true;
    return true;
  };
  const E = '(?=[\\s.,!?]|$)';
  take(new RegExp(`\\s(?:in|after)\\s+(\\d+|an?|one|half an?)\\s*(minutes?|mins?|hours?|hrs?)${E}`, 'i'), (m) => {
    const n = /^half/i.test(m[1]) ? 0.5 : /^(an?|one)$/i.test(m[1]) ? 1 : Number(m[1]);
    relMin = /^h/i.test(m[2]) ? n * 60 : n;
  });
  take(new RegExp(`\\s(?:at\\s+|@\\s*)?(\\d{1,2})(?:[:.](\\d{2}))?\\s*(a\\.?\\s?m\\.?|p\\.?\\s?m\\.?)${E}`, 'i'), (m) => {
    const h = Number(m[1]);
    if (h < 1 || h > 12) return;
    time = `${pad((h % 12) + (/p/i.test(m[3]) ? 12 : 0))}:${m[2] || '00'}`;
  })
    || take(new RegExp(`\\s(?:at\\s+|@\\s*)?([01]?\\d|2[0-3])[:.]([0-5]\\d)${E}`, 'i'), (m) => {
      time = `${pad(+m[1])}:${m[2]}`;
      ambiguous = !m[1].startsWith('0') && +m[1] >= 1 && +m[1] <= 11;
    })
    || take(new RegExp(`\\s(?:at\\s+)?noon${E}`, 'i'), () => { time = '12:00'; })
    || take(new RegExp(`\\s(?:at|@)\\s*([01]?\\d|2[0-3])${E}`, 'i'), (m) => {
      time = `${pad(+m[1])}:00`;
      ambiguous = !m[1].startsWith('0') && +m[1] >= 1 && +m[1] <= 11;
    });
  take(new RegExp(`\\s(?:today|tonight)${E}`, 'i'), () => { date = today; })
    || take(new RegExp(`\\s(?:tomorrow|tmrw)${E}`, 'i'), () => { date = addDays(today, 1); })
    || take(new RegExp(`\\s(?:someday|some day|sometime)${E}`, 'i'), () => { someday = true; })
    || take(new RegExp(`\\s(?:on\\s+|next\\s+|this\\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)${E}`, 'i'), (m) => {
      date = addDays(today, ((WEEKDAYS.indexOf(m[1].toLowerCase()) - now.getDay() + 7) % 7) || 7);
    });
  let title = s.replace(/\s+/g, ' ').trim().replace(/[\s.,!?]+$/, '').replace(/\s+(?:at|on|for|by|to)$/i, '').trim();
  title = title.charAt(0).toUpperCase() + title.slice(1);
  if (relMin > 0) {
    const d = new Date(+now + relMin * 60_000);
    date = ymd(d);
    time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  if (someday) return { title, date: null, time: null, someday: true, found };
  if (time && ambiguous && (!date || date === today) && fireAt(today, time) <= +now) {
    const pm = `${pad(+time.slice(0, 2) + 12)}:${time.slice(3)}`;
    if (fireAt(today, pm) > +now) time = pm; // "dinner at 8" in the evening = 8 PM
  }
  if (time && !date && fireAt(today, time) <= +now) date = addDays(today, 1);
  return { title, date, time, someday: false, found };
}

function wireAddForm(v) {
  const form = $('#add'), title = $('#add-title'), time = $('#add-time'), date = $('#add-date'), rep = $('#add-rep');
  const defaultDate = () => (v === 'today' ? todayStr() : v === 'tomorrow' ? addDays(todayStr(), 1) : '');
  const refresh = () => {
    $('#chip-time .lbl').textContent = time.value ? fmtTime(time.value) : 'Time';
    $('#chip-time').classList.toggle('set', !!time.value);
    $('#chip-date .lbl').textContent = date.value ? fmtDate(date.value) : 'Someday';
    $('#chip-date').classList.toggle('set', date.value !== defaultDate());
    $('#chip-rep .lbl').textContent = rep.value ? REPEAT[rep.value] : 'Repeat';
    $('#chip-rep').classList.toggle('set', !!rep.value);
    form.classList.toggle('open', !!(title.value || time.value || rep.value || date.value !== defaultDate()));
    // Live preview of what was understood from the words.
    const r = resolve();
    const hint = $('#add-hint');
    if (r && r.parsed) {
      hint.textContent = `→ ${r.date ? fmtDate(r.date) : 'Someday'}${r.time ? ' · ' + fmtTime(r.time) : ''}`;
      hint.hidden = false;
    } else hint.hidden = true;
  };
  /** Combine typed/spoken words with the Time / Date chips (chips win). */
  const resolve = () => {
    const raw = title.value.trim();
    if (!raw) return null;
    const p = parseQuick(raw);
    const t = p.title || raw;
    const dateChip = date.value !== defaultDate();
    let tm = time.value || p.time || null;
    let d = dateChip ? date.value || null : p.someday ? null : p.date || date.value || null;
    if ((tm || rep.value) && !d) d = todayStr();
    if (tm && !time.value && !dateChip && !p.date && d === todayStr() && fireAt(d, tm) <= Date.now()) d = addDays(d, 1);
    const parsed = p.found && !!p.title && (p.time || p.date || p.someday) && !(time.value && dateChip);
    return { title: p.title ? t : raw, date: d, time: tm, parsed };
  };
  const reset = () => { title.value = ''; time.value = ''; rep.value = ''; date.value = defaultDate(); refresh(); };
  reset();
  for (const el of [title, time, date, rep]) { el.addEventListener('input', refresh); el.addEventListener('change', refresh); }
  form.addEventListener('click', (e) => {
    const x = e.target.closest('[data-clear]');
    if (x) { e.preventDefault(); $('#' + x.dataset.clear).value = ''; refresh(); }
  });
  const submit = ({ keepFocus = true } = {}) => {
    const r = resolve();
    if (!r) { title.focus(); return; }
    addTask({ title: r.title, date: r.date, time: r.time, repeat: rep.value || null });
    reset();
    if (keepFocus) title.focus();
    return r;
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });

  // Voice: speak a task, it is added with the date and time it heard.
  const mic = $('#add-mic');
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null;
  mic.addEventListener('click', () => {
    if (rec) { rec.stop(); return; }
    if (!SR) {
      title.focus();
      toast('Tap the 🎤 on the keyboard and speak, e.g. “Call mom tomorrow at 8pm”');
      return;
    }
    rec = new SR();
    rec.lang = navigator.language || 'en-US';
    rec.interimResults = true;
    rec.continuous = false;
    let finalText = '';
    mic.classList.add('listening');
    title.placeholder = 'Listening…';
    rec.onresult = (ev) => {
      let txt = '';
      for (const res of ev.results) { txt += res[0].transcript; if (res.isFinal) finalText = txt; }
      title.value = txt;
      refresh();
    };
    rec.onerror = (ev) => {
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') toast('Allow microphone access, or tap the 🎤 on the keyboard instead');
      else if (ev.error !== 'no-speech' && ev.error !== 'aborted') toast('Didn’t catch that. Try again.');
    };
    rec.onend = () => {
      rec = null;
      mic.classList.remove('listening');
      title.placeholder = v === 'someday' ? 'Add to Someday' : 'Add a task';
      if ((finalText || title.value).trim()) {
        const r = submit({ keepFocus: false });
        if (r) toast(`Added “${r.title}”${r.date ? ' · ' + fmtDate(r.date) : ' · Someday'}${r.time ? ' ' + fmtTime(r.time) : ''}`);
      }
    };
    try { rec.start(); } catch { rec = null; mic.classList.remove('listening'); title.focus(); }
  });
}

// ---- stats
function statsHTML() {
  const log = S.doneLog, t0 = todayStr();
  const days = [];
  for (let i = 13; i >= 0; i--) { const d = addDays(t0, -i); days.push({ d, n: log[d] || 0 }); }
  const max = Math.max(1, ...days.map((x) => x.n));
  let streak = 0;
  for (let d = log[t0] ? t0 : addDays(t0, -1); log[d]; d = addDays(d, -1)) streak++;
  let best = 0, run = 0, prev = null;
  for (const d of Object.keys(log).filter((k) => log[k] > 0).sort()) {
    run = prev && addDays(prev, 1) === d ? run + 1 : 1;
    best = Math.max(best, run); prev = d;
  }
  const total = Object.values(log).reduce((a, b) => a + b, 0);
  const week = days.slice(-7).reduce((a, x) => a + x.n, 0);
  const bars = days.map((x) => `<div class="bar${x.n ? ' on' : ''}${x.d === t0 ? ' today' : ''}">
      <span class="c">${x.n || ''}</span><span class="b" style="height:${(x.n / max) * 100}%"></span>
      <span class="d">${parseYmd(x.d).toLocaleDateString([], { weekday: 'narrow' })}</span></div>`).join('');
  return `<div class="stats">
    <div class="cards">
      <div class="stat"><div class="n accent">${streak}</div><div class="l">day streak</div></div>
      <div class="stat"><div class="n">${best}</div><div class="l">best streak</div></div>
      <div class="stat"><div class="n">${log[t0] || 0}</div><div class="l">done today</div></div>
      <div class="stat"><div class="n">${week}</div><div class="l">last 7 days</div></div>
    </div>
    <h3 class="sec">Done per day · last 14 days</h3>
    <div class="chart">${bars}</div>
    <p class="foot">${total} tasks completed in total</p>
    ${activityHTML()}
  </div>`;
}

function activityHTML() {
  const ev = S.log.slice(-200).reverse();
  if (!ev.length) return '';
  const when = (e) => (!e.date ? ' to Someday'
    : ` for ${fmtDate(e.date)}${e.time ? ' at ' + fmtTime(e.time) : ''}${e.repeat ? ', ' + REPEAT[e.repeat].toLowerCase() : ''}`);
  const text = (e) => {
    const q = `“${esc(e.title)}”`;
    switch (e.type) {
      case 'add': return `Added ${q}${esc(when(e))}${e.src === 'siri' ? ' <span class="src">via Siri</span>' : ''}`;
      case 'edit': return `Changed ${q} →${esc(when(e))}`;
      case 'done': return `Completed ${q}`;
      case 'undone': return `Marked ${q} not done`;
      case 'delete': return `Deleted ${q}`;
      case 'restore': return `Restored ${q}`;
      default: return q;
    }
  };
  let html = '<h3 class="sec">Activity</h3><div class="activity">';
  let day = '';
  for (const e of ev) {
    const d = ymd(new Date(e.at));
    if (d !== day) { day = d; html += `<div class="ev-day">${esc(fmtDate(d))}</div>`; }
    const t = new Date(e.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    html += `<div class="ev ev-${e.type}"><span class="ev-t">${t}</span><span class="ev-x">${text(e)}</span></div>`;
  }
  return html + '</div>';
}

// ---- settings
function syncStatusText() {
  if (!workerUrl()) return { text: 'Not set. Your tasks are saved on this phone only.' };
  if (!navigator.onLine) return { text: 'Offline. Changes will sync when you are back online.' };
  if (D.syncError) return { text: 'Sync problem: ' + D.syncError, err: true };
  if (D.lastSync) return { text: `Synced ${new Date(D.lastSync).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`, ok: true };
  return { text: 'Not synced yet.' };
}
function updateSyncStatus() {
  const el = $('#sync-status');
  if (!el) return;
  const s = syncStatusText();
  el.textContent = s.text;
  el.className = 'note' + (s.err ? ' err' : s.ok ? ' ok' : '');
}

function settingsHTML() {
  const p = pushInfo();
  const theme = S.settings.theme;
  const seg = (v, l) => `<button data-theme-set="${v}" class="${theme === v ? 'on' : ''}">${l}</button>`;
  return `<div class="settings">
    <h3 class="sec">Reminders</h3>
    <div class="card">
      <p class="note${p.on ? ' ok' : p.err ? ' err' : ''}">${esc(p.text)}</p>
      ${p.can ? '<button class="btn primary" id="push-on">Turn on reminders</button>' : ''}
      ${p.on ? '<button class="btn" id="push-test">Send a test notification</button>' : ''}
    </div>

    <h3 class="sec">Sync server</h3>
    <div class="card">
      <input class="field-in" id="srv" type="url" inputmode="url" autocapitalize="off" autocorrect="off" spellcheck="false"
        placeholder="https://today-push.yourname.workers.dev" value="${esc(D.workerUrl || CFG.workerUrl || '')}">
      <p class="note" id="sync-status"></p>
      <button class="btn" id="sync-now">Sync now</button>
    </div>

    <h3 class="sec">Siri</h3>
    <div class="card">
      <p class="note">${workerUrl()
        ? 'Add tasks by voice: “Hey Siri, Add to Today”, then say something like “Call mom tomorrow at 5pm”. Set it up once in the Shortcuts app with these two values:'
        : 'Set the sync server first, then you can add tasks with Siri.'}</p>
      ${workerUrl() ? `<code class="code">${esc(workerUrl())}/add</code>
      <div class="row-btns"><button class="btn" id="siri-url">Copy address</button><button class="btn" id="siri-code">Copy sync code</button></div>` : ''}
    </div>

    <h3 class="sec">Sync code</h3>
    <div class="card">
      <p class="note">Your private key to this data. Use it to restore after reinstalling, or to link another device. Don't share it.</p>
      <code class="code" id="code">••••••••••••••••</code>
      <div class="row-btns"><button class="btn" id="code-show">Show</button><button class="btn" id="code-copy">Copy</button></div>
      <button class="btn" id="code-use">Use a code from another device…</button>
    </div>

    <h3 class="sec">Appearance</h3>
    <div class="seg">${seg('dark', 'Dark')}${seg('light', 'Light')}${seg('auto', 'Automatic')}</div>

    <h3 class="sec">Your data</h3>
    <div class="card">
      <div class="row-btns"><button class="btn" id="export">Export JSON</button><button class="btn" id="import">Import JSON</button></div>
      <input type="file" id="import-file" accept="application/json,.json" hidden>
    </div>
    <p class="foot">Today · ${S.tasks.length} tasks stored</p>
  </div>`;
}

function wireSettings() {
  updateSyncStatus();
  const on = (id, fn) => { const el = $('#' + id); if (el) el.addEventListener('click', fn); };
  on('push-on', enablePush);
  on('push-test', async () => {
    try {
      const r = await api('/api/test', { method: 'POST' });
      const res = (r.data && r.data.results) || [];
      if (!res.length) toast('No device subscribed. Turn reminders on again.');
      else if (res.every((x) => x.status >= 200 && x.status < 300)) toast('Sent. It should arrive in a few seconds.');
      else toast('Push service said: ' + res.map((x) => `${x.status} ${x.error || ''}`).join(', '));
    } catch (e) { toast(e.message); }
  });
  $('#srv').addEventListener('change', (e) => {
    let v = e.target.value.trim().replace(/\/+$/, '');
    if (v && !/^https?:\/\//.test(v)) v = 'https://' + v;
    e.target.value = v;
    D.workerUrl = v; D.remHash = ''; D.dirty = true; D.subEndpoint = ''; D.syncError = '';
    saveDevice();
    sync({ pull: true }).then(() => { refreshPush(); render(); });
  });
  on('sync-now', () => { D.remHash = ''; sync({ pull: true }); });
  on('siri-url', async () => { try { await navigator.clipboard.writeText(`${workerUrl()}/add`); toast('Address copied'); } catch { toast(`${workerUrl()}/add`); } });
  on('siri-code', async () => { try { await navigator.clipboard.writeText(`${D.userId}.${D.secret}`); toast('Sync code copied'); } catch { $('#code').textContent = `${D.userId}.${D.secret}`; } });
  on('code-show', () => { $('#code').textContent = `${D.userId}.${D.secret}`; });
  on('code-copy', async () => {
    try { await navigator.clipboard.writeText(`${D.userId}.${D.secret}`); toast('Sync code copied'); } catch { $('#code').textContent = `${D.userId}.${D.secret}`; }
  });
  on('code-use', async () => {
    const v = (prompt('Paste the sync code from your other device:') || '').trim();
    if (!v) return;
    const m = v.match(/^([a-f0-9]{16})\.([a-f0-9]{32})$/);
    if (!m) { toast('That doesn’t look like a sync code'); return; }
    if (!workerUrl()) { toast('Set the sync server first'); return; }
    if (!confirm('Replace the tasks on this device with the ones saved under this code?')) return;
    Object.assign(D, { userId: m[1], secret: m[2], remHash: '', dirty: false, subEndpoint: '', syncError: '' });
    saveDevice();
    S.updatedAt = 0;
    await sync({ pull: true });
    refreshPush();
    toast(D.syncError ? 'Could not load: ' + D.syncError : 'Linked');
    render();
  });
  for (const b of document.querySelectorAll('[data-theme-set]')) {
    b.addEventListener('click', () => { S.settings.theme = b.dataset.themeSet; applyTheme(); commit(); });
  }
  on('export', exportData);
  on('import', () => $('#import-file').click());
  $('#import-file').addEventListener('change', importData);
}

async function exportData() {
  const data = JSON.stringify({ app: 'today-pwa', version: 1, exportedAt: new Date().toISOString(), state: S }, null, 2);
  const name = `today-backup-${todayStr()}.json`;
  const file = new File([data], name, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

async function importData(e) {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const obj = JSON.parse(await f.text());
    const st = obj && obj.state ? obj.state : obj;
    if (!st || !Array.isArray(st.tasks)) throw new Error('No tasks found in that file');
    const next = normalize(st);
    if (!confirm(`Replace everything with this backup (${next.tasks.length} tasks)?`)) return;
    S = next;
    rollover();
    D.remHash = '';
    applyTheme();
    commit();
    toast('Backup imported');
  } catch (err) { toast('Import failed: ' + err.message); }
}

function applyTheme() {
  const m = S.settings.theme;
  const dark = m === 'auto' ? matchMedia('(prefers-color-scheme: dark)').matches : m !== 'light';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  $('meta[name="theme-color"]').content = dark ? '#000000' : '#ffffff';
}

// ---------------------------------------------------------------- toast
let toastTimer = null;
function toast(msg, action, fn) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button type="button">${esc(action)}</button>` : ''}`;
  el.hidden = false;
  if (action) el.querySelector('button').onclick = () => { el.hidden = true; fn(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, action ? 5000 : 3000);
}

// ---------------------------------------------------------------- edit sheet
const sheet = $('#sheet');
let editingId = null;
function openEdit(id) {
  const t = find(id);
  if (!t) return;
  editingId = id;
  $('#e-title').value = t.title;
  $('#e-date').value = t.date || '';
  $('#e-time').value = t.time || '';
  $('#e-repeat').value = t.repeat || '';
  refreshEdit();
  sheet.showModal();
}
function refreshEdit() {
  $('#e-cal').hidden = !($('#e-date').value && $('#e-time').value);
}
for (const id of ['e-date', 'e-time', 'e-repeat']) $('#' + id).addEventListener('input', refreshEdit);
$('#e-someday').onclick = () => { $('#e-date').value = ''; $('#e-time').value = ''; $('#e-repeat').value = ''; refreshEdit(); };
$('#e-notime').onclick = () => { $('#e-time').value = ''; refreshEdit(); };
$('#e-cancel').onclick = () => sheet.close();
$('#e-del').onclick = () => { sheet.close(); removeTask(editingId); };
$('#e-cal').onclick = () => {
  const t = find(editingId);
  if (t) openCalendar({ ...t, title: $('#e-title').value.trim() || t.title, date: $('#e-date').value, time: $('#e-time').value, repeat: $('#e-repeat').value || null });
};
sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); });
$('#edit').addEventListener('submit', (e) => {
  e.preventDefault();
  const t = find(editingId);
  if (!t) { sheet.close(); return; }
  const was = JSON.stringify([t.title, t.date, t.time, t.repeat]);
  t.title = $('#e-title').value.trim() || t.title;
  t.date = $('#e-date').value || null;
  t.time = t.date ? $('#e-time').value || null : null;
  const rep = t.date ? $('#e-repeat').value || null : null;
  if (rep && !t.seriesId) t.seriesId = uid();
  t.repeat = rep;
  t.repeatDay = rep === 'weekly' ? parseYmd(t.date).getDay() : null;
  if (t.date && !t.done && t.date < todayStr()) t.date = todayStr();
  t.updatedAt = Date.now();
  if (JSON.stringify([t.title, t.date, t.time, t.repeat]) !== was) logEvent('edit', t);
  sheet.close();
  commit();
});

// ---------------------------------------------------------------- gestures
// Tap = complete · swipe left = delete · swipe right / long-press = edit · drag handle = reorder
let G = null;

main.addEventListener('pointerdown', (e) => {
  const li = e.target.closest('li.task');
  if (!li || (e.pointerType === 'mouse' && e.button !== 0) || G) return;
  if (e.target.closest('.cal')) return;
  if (e.target.closest('.handle')) { startDrag(e, li); return; }
  G = {
    li, row: li.querySelector('.row'), id: li.dataset.id, pid: e.pointerId,
    x: e.clientX, y: e.clientY, dx: 0, mode: null,
    timer: setTimeout(() => { if (G && !G.mode) { G.mode = 'long'; openEdit(G.id); } }, 550),
  };
});

main.addEventListener('pointermove', (e) => {
  if (!G || e.pointerId !== G.pid) return;
  if (G.drag) { dragMove(e); return; }
  const dx = e.clientX - G.x, dy = e.clientY - G.y;
  if (!G.mode) {
    if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      G.mode = 'swipe'; clearTimeout(G.timer);
      G.li.classList.add('swiping');
      try { G.row.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    } else if (Math.abs(dy) > 10) {
      G.mode = 'scroll'; clearTimeout(G.timer);
    }
  }
  if (G.mode === 'swipe') {
    G.dx = dx;
    G.row.style.transform = `translateX(${dx}px)`;
    G.li.classList.toggle('dir-left', dx < 0);
    G.li.classList.toggle('dir-right', dx > 0);
    G.li.classList.toggle('armed', Math.abs(dx) > G.row.offsetWidth * 0.3);
  }
});

function endGesture(e) {
  if (!G || e.pointerId !== G.pid) return;
  if (G.drag) { dragEnd(e.type === 'pointercancel'); return; }
  clearTimeout(G.timer);
  const g = G;
  G = null;
  if (g.mode === 'swipe') {
    const w = g.row.offsetWidth;
    if (e.type !== 'pointercancel' && g.dx < -w * 0.3) {
      g.row.style.transition = 'transform .18s ease';
      g.row.style.transform = `translateX(${-w}px)`;
      setTimeout(() => removeTask(g.id), 170);
      return;
    }
    g.li.classList.remove('swiping', 'armed');
    g.row.style.transform = '';
    setTimeout(() => g.li.classList.remove('dir-left', 'dir-right'), 230);
    if (e.type !== 'pointercancel' && g.dx > w * 0.3) openEdit(g.id);
  } else if (!g.mode && e.type === 'pointerup') {
    toggle(g.id);
  }
}
main.addEventListener('pointerup', endGesture);
main.addEventListener('pointercancel', endGesture);
main.addEventListener('contextmenu', (e) => { if (e.target.closest('li.task')) e.preventDefault(); });
main.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act="cal"]');
  if (b) openCalendar(find(b.closest('li.task').dataset.id));
});

function startDrag(e, li) {
  e.preventDefault();
  const items = [...li.parentElement.querySelectorAll(':scope > li[data-drag]')];
  const rects = items.map((el) => el.getBoundingClientRect());
  const idx = items.indexOf(li);
  G = { drag: true, pid: e.pointerId, li, items, rects, idx, to: idx, y0: e.clientY, h: rects[idx].height };
  try { e.target.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  li.classList.add('dragging');
  for (const el of items) if (el !== li) el.classList.add('shift');
}
function dragMove(e) {
  const { rects, idx, items, h } = G;
  const lo = rects[0].top - rects[idx].top, hi = rects[rects.length - 1].top - rects[idx].top;
  const dy = Math.max(lo - 10, Math.min(hi + 10, e.clientY - G.y0));
  G.li.style.transform = `translateY(${dy}px)`;
  const center = rects[idx].top + rects[idx].height / 2 + dy;
  let to = 0;
  rects.forEach((r, j) => { if (j !== idx && r.top + r.height / 2 < center) to++; });
  G.to = to;
  items.forEach((el, j) => {
    if (j === idx) return;
    const s = idx < j && j <= to ? -h : to <= j && j < idx ? h : 0;
    el.style.transform = s ? `translateY(${s}px)` : '';
  });
}
function dragEnd(cancel) {
  const { items, idx, to } = G;
  G = null;
  for (const el of items) { el.style.transform = ''; el.classList.remove('shift', 'dragging'); }
  if (cancel || to === idx) return;
  const ids = items.map((el) => el.dataset.id);
  ids.splice(to, 0, ids.splice(idx, 1)[0]);
  const tasks = ids.map(find).filter(Boolean);
  const base = Math.min(...tasks.map((t) => t.order || 0));
  tasks.forEach((t, i) => { t.order = base + i; t.updatedAt = Date.now(); });
  commit();
}

// ---------------------------------------------------------------- start
for (const b of document.querySelectorAll('#tabs button')) b.addEventListener('click', () => setView(b.dataset.view));
$('#settings-btn').addEventListener('click', () => setView(view === 'settings' ? 'today' : 'settings'));
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

let lastDay = todayStr();
function dayCheck() {
  const t = todayStr();
  if (rollover()) commit();
  else if (t !== lastDay) { render(); scheduleSync(); }
  lastDay = t;
}
setInterval(dayCheck, 30_000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  dayCheck();
  sync({ pull: true });
});
window.addEventListener('online', () => sync({ pull: true }));

if (rollover()) { S.updatedAt = Date.now(); D.dirty = true; }
persist();
saveDevice();
applyTheme();
setView('today');
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
sync({ pull: true }).then(refreshPush);

// Exposed for debugging in the browser console.
window.today = { get state() { return S; }, device: D, computeReminders, buildICS, sync };
})();
