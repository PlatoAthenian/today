// Minimal Web Push (RFC 8030) with VAPID (RFC 8292) and aes128gcm payload
// encryption (RFC 8291), using only the Web Crypto API. No dependencies.

const enc = new TextEncoder();

function b64uEncode(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDecode(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Create a new VAPID key pair. publicKey is what browsers need (base64url). */
async function generateVapidKeys() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privateJwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return { publicKey: b64uEncode(raw), privateJwk };
}

const jwtCache = new Map(); // audience -> { header, expires }

async function vapidHeader(endpoint, keys, subject) {
  const aud = new URL(endpoint).origin;
  const now = Math.floor(Date.now() / 1000);
  const hit = jwtCache.get(aud);
  if (hit && hit.subject === subject && hit.expires - now > 3600) return hit.header;

  const exp = now + 12 * 3600;
  const h = b64uEncode(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const p = b64uEncode(enc.encode(JSON.stringify({ aud, exp, sub: subject })));
  const key = await crypto.subtle.importKey(
    'jwk', { ...keys.privateJwk, key_ops: ['sign'] },
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  // Web Crypto returns the raw r||s signature, which is exactly what JWS ES256 wants.
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${h}.${p}`)));
  const header = `vapid t=${h}.${p}.${b64uEncode(sig)}, k=${keys.publicKey}`;
  jwtCache.set(aud, { header, expires: exp, subject });
  return header;
}

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

/** Encrypt a payload for one push subscription (RFC 8291, aes128gcm). */
async function encryptPayload(subscription, plaintext) {
  const uaPublic = b64uDecode(subscription.keys.p256dh);
  const authSecret = b64uDecode(subscription.keys.auth);

  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));

  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  // 0x02 = padding delimiter for the last (and only) record.
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(plaintext, new Uint8Array([2]))));

  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, ct);
}

/**
 * Send one push message. Returns { status, ok, gone, text }.
 * gone = true means the subscription is dead and should be deleted.
 */
async function sendPush(subscription, payload, keys, subject, { ttl = 3600, urgency = 'high' } = {}) {
  const body = await encryptPayload(subscription, enc.encode(JSON.stringify(payload)));
  const res = await fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidHeader(subscription.endpoint, keys, subject),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(ttl),
      Urgency: urgency,
    },
    body,
  });
  const text = res.ok ? '' : (await res.text().catch(() => '')).slice(0, 300);
  return { status: res.status, ok: res.ok, gone: res.status === 404 || res.status === 410, text };
}

// Today — sync + reminder Worker.
//
// Routes
//   GET  /                health check
//   GET  /api/vapid       public VAPID key for subscribing
//   GET  /api/sync        download this device's saved data         (auth)
//   PUT  /api/sync        upload data and/or upcoming reminders     (auth)
//   POST /api/subscribe   save a push subscription                  (auth)
//   POST /api/unsubscribe remove a push subscription                (auth)
//   POST /api/test        send a test notification now              (auth)
//   GET  /api/inbox       tasks added by voice, waiting for the app (auth)
//   POST /api/inbox/ack   confirm the app saved them                (auth)
//   POST /add             add a task from an Apple Shortcut / Siri  (code + text)
//   GET  /ics?d=...       serve a calendar file built by the app
//
// Cron (every minute): send push notifications for reminders that are due.
//
// Auth: "Authorization: Bearer <userId>.<secret>". There are no accounts: each
// install makes up a random id + secret, and the first request creates it.


const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
     id TEXT PRIMARY KEY, token_hash TEXT NOT NULL,
     state TEXT, updated_at INTEGER, created_at INTEGER NOT NULL, tz TEXT)`,
  `CREATE TABLE IF NOT EXISTS subscriptions (
     endpoint TEXT PRIMARY KEY, user_id TEXT NOT NULL,
     data TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_subs_user ON subscriptions(user_id)`,
  `CREATE TABLE IF NOT EXISTS reminders (
     id TEXT PRIMARY KEY, user_id TEXT NOT NULL, fire_at INTEGER NOT NULL,
     title TEXT NOT NULL, body TEXT, sent INTEGER NOT NULL DEFAULT 0,
     gen INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS idx_rem_due ON reminders(sent, fire_at)`,
  `CREATE INDEX IF NOT EXISTS idx_rem_user ON reminders(user_id)`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS inbox (
     id TEXT PRIMARY KEY, user_id TEXT NOT NULL, task TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_user ON inbox(user_id)`,
];

const MAX_BODY = 1_500_000;
const MAX_REMINDERS = 300;

let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)))
      // Databases created by an older version lack this column; the error when it exists is expected.
      .then(() => env.DB.prepare('ALTER TABLE users ADD COLUMN tz TEXT').run().catch(() => {}))
      .catch((e) => {
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

// ---------- helpers

function cors(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

function json(env, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(env) },
  });
}

async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Returns { id, exists } or null if the token is malformed / wrong. */
function authenticate(req, env, createIfMissing) {
  const m = (req.headers.get('Authorization') || '').match(/^Bearer (\S+)$/);
  return m ? checkCode(m[1], env, createIfMissing) : null;
}

async function checkCode(code, env, createIfMissing) {
  const m = String(code || '').trim().match(/^([a-f0-9]{16,64})\.([a-f0-9]{32,128})$/);
  if (!m) return null;
  const [, id, secret] = m;
  const hash = await sha256hex(secret);
  const sel = env.DB.prepare('SELECT token_hash FROM users WHERE id = ?').bind(id);
  let row = await sel.first();
  if (!row && createIfMissing) {
    await env.DB.prepare('INSERT OR IGNORE INTO users (id, token_hash, created_at) VALUES (?, ?, ?)')
      .bind(id, hash, Date.now()).run();
    row = await sel.first();
  }
  if (!row) return { id, exists: false };
  return safeEqual(row.token_hash, hash) ? { id, exists: true } : null;
}

let vapidCache = null;
async function getVapid(env) {
  if (vapidCache) return vapidCache;
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_JWK) {
    return (vapidCache = { publicKey: env.VAPID_PUBLIC_KEY, privateJwk: JSON.parse(env.VAPID_PRIVATE_JWK) });
  }
  // Generated once on first use and stored in D1, so there is nothing to configure.
  const sel = env.DB.prepare("SELECT value FROM meta WHERE key = 'vapid'");
  let row = await sel.first();
  if (!row) {
    const keys = await generateVapidKeys();
    await env.DB.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('vapid', ?)").bind(JSON.stringify(keys)).run();
    row = await sel.first();
  }
  return (vapidCache = JSON.parse(row.value));
}

async function getSubject(env) {
  if (env.VAPID_SUBJECT) return env.VAPID_SUBJECT;
  // Falls back to the app's own https origin, saved when a device subscribes.
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'subject'").first();
  return row ? row.value : 'mailto:webpush@example.com';
}

async function pushToUser(env, userId, payload) {
  const { results } = await env.DB.prepare('SELECT endpoint, data FROM subscriptions WHERE user_id = ?').bind(userId).all();
  if (!results.length) return [];
  const keys = await getVapid(env);
  const subject = await getSubject(env);
  const out = [];
  for (const row of results) {
    try {
      const r = await sendPush(JSON.parse(row.data), payload, keys, subject);
      if (r.gone) await env.DB.prepare('DELETE FROM subscriptions WHERE endpoint = ?').bind(row.endpoint).run();
      out.push({ service: new URL(row.endpoint).host, status: r.status, error: r.text || undefined });
    } catch (e) {
      out.push({ service: new URL(row.endpoint).host, status: 0, error: String(e && e.message || e) });
    }
  }
  return out;
}

async function saveReminders(env, userId, list) {
  const gen = Date.now();
  const stmts = [];
  for (const r of list.slice(0, MAX_REMINDERS)) {
    if (!r || typeof r.id !== 'string' || !Number.isFinite(r.at) || typeof r.title !== 'string') continue;
    stmts.push(env.DB.prepare(
      `INSERT INTO reminders (id, user_id, fire_at, title, body, sent, gen) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title, body = excluded.body,
         sent = CASE WHEN reminders.fire_at = excluded.fire_at THEN reminders.sent ELSE 0 END,
         fire_at = excluded.fire_at, gen = excluded.gen`,
    ).bind(`${userId}:${r.id.slice(0, 100)}`, userId, Math.round(r.at), r.title.slice(0, 200), String(r.body || '').slice(0, 200), gen));
  }
  // Anything not in this upload (deleted/completed/edited tasks) is removed.
  stmts.push(env.DB.prepare('DELETE FROM reminders WHERE user_id = ? AND gen <> ?').bind(userId, gen));
  await env.DB.batch(stmts);
}

// ---------- voice / Shortcut quick add

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const pad2 = (n) => String(n).padStart(2, '0');

function validTz(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** Wall-clock parts of a moment in a time zone. */
function localParts(ts, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute,
    wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}

/** The UTC moment when it is date + time on the wall clock in tz. */
function zonedTime(date, time, tz) {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  const want = Date.UTC(y, m - 1, d, h, mi);
  let guess = want;
  for (let i = 0; i < 3; i++) {
    const p = localParts(guess, tz);
    guess += want - Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi);
  }
  return guess;
}

function shiftDate(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/**
 * "Call mom tomorrow at 5 p.m." -> { title: "Call mom", date: "2026-12-12", time: "17:00" }
 * Understands: today, tonight, tomorrow, someday, weekday names, "in 20 minutes",
 * "in 2 hours", "5pm", "5:30 p.m.", "at 17:30", "noon".
 */
function parseQuickTask(text, tz, now = Date.now()) {
  let s = ` ${String(text).replace(/\s+/g, ' ').trim()} `;
  const L = localParts(now, tz);
  const today = `${L.y}-${pad2(L.m)}-${pad2(L.d)}`;
  let date = null, time = null, someday = false, relMin = 0, ambiguous = false;
  const take = (re, fn) => {
    const m = s.match(re);
    if (!m) return false;
    s = `${s.slice(0, m.index)} ${s.slice(m.index + m[0].length)}`;
    fn(m);
    return true;
  };
  const END = '(?=[\\s.,!?]|$)';

  take(/\s(?:in|after)\s+(\d+|an?|one|half an?)\s*(minutes?|mins?|hours?|hrs?)(?=[\s.,!?]|$)/i, (m) => {
    const n = /^half/i.test(m[1]) ? 0.5 : /^(an?|one)$/i.test(m[1]) ? 1 : Number(m[1]);
    relMin = /^h/i.test(m[2]) ? n * 60 : n;
  });
  take(new RegExp(`\\s(?:at\\s+|@\\s*)?(\\d{1,2})(?:[:.](\\d{2}))?\\s*(a\\.?\\s?m\\.?|p\\.?\\s?m\\.?)${END}`, 'i'), (m) => {
    const h = (Number(m[1]) % 12) + (/p/i.test(m[3]) ? 12 : 0);
    time = `${pad2(h)}:${m[2] || '00'}`;
  })
    || take(/\s(?:at\s+|@\s*)?([01]?\d|2[0-3])[:.]([0-5]\d)(?=[\s.,!?]|$)/i, (m) => {
      time = `${pad2(+m[1])}:${m[2]}`;
      ambiguous = !m[1].startsWith('0') && +m[1] >= 1 && +m[1] <= 11;
    })
    || take(/\s(?:at\s+)?noon(?=[\s.,!?]|$)/i, () => { time = '12:00'; })
    || take(/\sat\s+([01]?\d|2[0-3])(?=[\s.,!?]|$)/i, (m) => {
      time = `${pad2(+m[1])}:00`;
      ambiguous = !m[1].startsWith('0') && +m[1] >= 1 && +m[1] <= 11;
    });

  take(/\s(?:today|tonight)(?=[\s.,!?]|$)/i, () => { date = today; })
    || take(/\s(?:tomorrow|tmrw)(?=[\s.,!?]|$)/i, () => { date = shiftDate(today, 1); })
    || take(/\s(?:someday|some day|sometime|later)(?=[\s.,!?]|$)/i, () => { someday = true; })
    || take(/\s(?:on\s+|next\s+|this\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)(?=[\s.,!?]|$)/i, (m) => {
      const diff = ((WEEKDAYS.indexOf(m[1].toLowerCase()) - L.wd + 7) % 7) || 7;
      date = shiftDate(today, diff);
    });

  let title = s.replace(/\s+/g, ' ').trim().replace(/[\s.,!?]+$/, '').replace(/\s+(?:at|on|for|by|to)$/i, '').trim();
  title = title.charAt(0).toUpperCase() + title.slice(1);

  if (relMin > 0) {
    const p = localParts(now + relMin * 60_000, tz);
    date = `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
    time = `${pad2(p.h)}:${pad2(p.mi)}`;
  }
  if (someday) return { title, date: null, time: null, at: null };
  // "at 8" with no am/pm: if 8 AM has already passed today but 8 PM hasn't, mean 8 PM.
  if (time && ambiguous && (!date || date === today) && zonedTime(today, time, tz) <= now) {
    const pm = `${pad2(+time.slice(0, 2) + 12)}:${time.slice(3)}`;
    if (zonedTime(today, pm, tz) > now) time = pm;
  }
  if (!date) date = today;
  // "Call mom at 9am" said at 10pm means tomorrow morning.
  if (time && date === today && zonedTime(date, time, tz) <= now) date = shiftDate(today, 1);
  return { title, date, time, at: time ? zonedTime(date, time, tz) : null };
}

function describeTask(t, tz, now) {
  if (!t.date) return `Added “${t.title}” to Someday.`;
  const today = (() => { const p = localParts(now, tz); return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`; })();
  const day = t.date === today ? 'today' : t.date === shiftDate(today, 1) ? 'tomorrow'
    : new Date(`${t.date}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
  const at = t.at ? ` at ${new Date(t.at).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' })}` : '';
  return `Added “${t.title}” for ${day}${at}.${t.at ? ' I’ll remind you.' : ''}`;
}

async function quickAdd(req, env, url) {
  const fields = Object.fromEntries(url.searchParams);
  const type = req.headers.get('Content-Type') || '';
  if (req.method === 'POST') {
    try {
      if (type.includes('json')) Object.assign(fields, await req.json());
      else if (type.includes('form')) for (const [k, v] of await req.formData()) fields[k] = String(v);
      else if (!fields.text) fields.text = await req.text();
    } catch { /* fall through to the checks below */ }
  }
  const reply = (msg, status = 200) => new Response(`${msg}\n`, {
    status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...cors(env) },
  });

  const user = await checkCode(fields.code, env, false);
  if (!user || !user.exists) return reply('That sync code isn’t recognized. Copy it again from the app: Settings, Sync code.');
  const text = String(fields.text || '').trim().slice(0, 300);
  if (!text) return reply('I didn’t catch the task. Try again.');

  const row = await env.DB.prepare('SELECT tz FROM users WHERE id = ?').bind(user.id).first();
  const tz = row && row.tz && validTz(row.tz) ? row.tz : 'UTC';
  const now = Date.now();
  const p = parseQuickTask(text, tz, now);
  if (!p.title) return reply('I didn’t catch a task name. Try again.');

  const id = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const task = { id, title: p.title.slice(0, 200), date: p.date, time: p.time, createdAt: now, source: 'siri' };
  const stmts = [env.DB.prepare('INSERT INTO inbox (id, user_id, task, created_at) VALUES (?, ?, ?, ?)')
    .bind(id, user.id, JSON.stringify(task), now)];
  if (p.at) {
    // Schedule the notification now, so it works even before the app is opened.
    // Same id format as the app uses, so the app's next sync keeps it instead of duplicating it.
    const body = new Date(p.at).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
    stmts.push(env.DB.prepare('INSERT OR REPLACE INTO reminders (id, user_id, fire_at, title, body, sent, gen) VALUES (?, ?, ?, ?, ?, 0, 0)')
      .bind(`${user.id}:${id}:${p.date}`, user.id, p.at, task.title, body));
  }
  await env.DB.batch(stmts);
  return reply(describeTask({ ...task, at: p.at }, tz, now));
}

// ---------- cron

async function sendDue(env) {
  await ensureSchema(env);
  const now = Date.now();
  // Small look-ahead so a cron run that starts a moment early isn't a minute late;
  // reminders more than 15 minutes stale are skipped rather than sent late.
  const { results } = await env.DB.prepare(
    'SELECT id, user_id, title, body, fire_at FROM reminders WHERE sent = 0 AND fire_at <= ? AND fire_at > ? ORDER BY fire_at LIMIT 100',
  ).bind(now + 20_000, now - 15 * 60_000).all();

  if (results.length) {
    // Mark first, so an overlapping run can never send twice.
    await env.DB.batch(results.map((r) => env.DB.prepare('UPDATE reminders SET sent = 1 WHERE id = ?').bind(r.id)));
    for (const r of results) {
      await pushToUser(env, r.user_id, {
        title: r.title,
        body: r.body || '',
        tag: r.id,
        ts: r.fire_at,
        url: './',
      });
    }
  }

  if (new Date(now).getUTCMinutes() === 0) {
    await env.DB.prepare('DELETE FROM reminders WHERE fire_at < ?').bind(now - 3 * 86_400_000).run();
  }
  return results.length;
}

// ---------- routes

async function handle(req, env) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;

  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
  if (path === '/' && method === 'GET') {
    return new Response('Today worker is running.\n', { headers: { 'Content-Type': 'text/plain', ...cors(env) } });
  }

  if (path === '/ics' && method === 'GET') {
    let text = '';
    try { text = new TextDecoder().decode(b64uDecode(url.searchParams.get('d') || '')); } catch { /* fall through */ }
    if (!text.startsWith('BEGIN:VCALENDAR') || !text.trimEnd().endsWith('END:VCALENDAR') || text.length > 8000) {
      return new Response('Bad calendar data', { status: 400 });
    }
    return new Response(text, {
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'inline; filename="task.ics"',
        'Cache-Control': 'no-store',
      },
    });
  }

  await ensureSchema(env);

  if (path === '/add' && (method === 'POST' || method === 'GET')) return quickAdd(req, env, url);

  if (path === '/api/vapid' && method === 'GET') {
    const { publicKey } = await getVapid(env);
    return json(env, { publicKey });
  }

  const user = await authenticate(req, env, method !== 'GET');
  if (!user) return json(env, { error: 'Unauthorized' }, 401);

  if (path === '/api/sync' && method === 'GET') {
    const row = user.exists
      ? await env.DB.prepare('SELECT state, updated_at FROM users WHERE id = ?').bind(user.id).first()
      : null;
    if (!row || !row.state) return json(env, { error: 'No data yet' }, 404);
    return json(env, { state: JSON.parse(row.state), updatedAt: row.updated_at });
  }

  if (path === '/api/sync' && method === 'PUT') {
    const text = await req.text();
    if (text.length > MAX_BODY) return json(env, { error: 'Too much data' }, 413);
    const body = JSON.parse(text);

    if (body.state !== undefined) {
      const updatedAt = Number(body.updatedAt) || Date.now();
      const row = await env.DB.prepare('SELECT state, updated_at FROM users WHERE id = ?').bind(user.id).first();
      if (row && row.state && row.updated_at > updatedAt) {
        // Another device saved something newer: send it back instead (last write wins).
        return json(env, { conflict: true, state: JSON.parse(row.state), updatedAt: row.updated_at }, 409);
      }
      await env.DB.prepare('UPDATE users SET state = ?, updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(body.state), updatedAt, user.id).run();
    }
    if (Array.isArray(body.reminders)) await saveReminders(env, user.id, body.reminders);
    if (typeof body.tz === 'string' && body.tz.length < 64 && validTz(body.tz)) {
      await env.DB.prepare('UPDATE users SET tz = ? WHERE id = ?').bind(body.tz, user.id).run();
    }
    return json(env, { ok: true });
  }

  if (path === '/api/inbox' && method === 'GET') {
    const { results } = await env.DB.prepare('SELECT task FROM inbox WHERE user_id = ? ORDER BY created_at').bind(user.id).all();
    return json(env, { items: results.map((r) => JSON.parse(r.task)) });
  }

  if (path === '/api/inbox/ack' && method === 'POST') {
    const { ids } = await req.json();
    if (Array.isArray(ids) && ids.length) {
      await env.DB.batch(ids.slice(0, 200).map((id) =>
        env.DB.prepare('DELETE FROM inbox WHERE id = ? AND user_id = ?').bind(String(id), user.id)));
    }
    return json(env, { ok: true });
  }

  if (path === '/api/subscribe' && method === 'POST') {
    const { subscription: s } = await req.json();
    if (!s || typeof s.endpoint !== 'string' || !s.endpoint.startsWith('https://') || !s.keys || !s.keys.p256dh || !s.keys.auth) {
      return json(env, { error: 'Invalid subscription' }, 400);
    }
    const data = JSON.stringify({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } });
    await env.DB.prepare('INSERT OR REPLACE INTO subscriptions (endpoint, user_id, data, created_at) VALUES (?, ?, ?, ?)')
      .bind(s.endpoint, user.id, data, Date.now()).run();
    const origin = req.headers.get('Origin');
    if (!env.VAPID_SUBJECT && origin && origin.startsWith('https://')) {
      await env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('subject', ?)").bind(origin).run();
    }
    return json(env, { ok: true });
  }

  if (path === '/api/unsubscribe' && method === 'POST') {
    const { endpoint } = await req.json();
    await env.DB.prepare('DELETE FROM subscriptions WHERE endpoint = ? AND user_id = ?').bind(String(endpoint), user.id).run();
    return json(env, { ok: true });
  }

  if (path === '/api/test' && method === 'POST') {
    const results = await pushToUser(env, user.id, {
      title: 'Reminders are working',
      body: 'This is a test notification from Today.',
      tag: 'test',
      url: './',
    });
    return json(env, { results });
  }

  return json(env, { error: 'Not found' }, 404);
}

export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (e) {
      return json(env, { error: String(e && e.message || e) }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendDue(env));
  },
};
