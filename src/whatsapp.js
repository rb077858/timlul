// WhatsApp voice messages, transcribed (in testing: only for the emails in WA_ALLOWED_EMAILS).
//
// WhatsApp can't run inside a Cloudflare Worker: a linked device is a long-lived connection, so a small separate
// program keeps it, the "bridge" (tools/whatsapp-bridge). Today it runs on the owner's computer; later the same
// program can run on any server, with no change here. The two sides talk over HTTPS, both ways with one secret:
//
//   site → Worker → bridge   linking (QR / 8-digit code), the account's state, its chats, unlinking
//   bridge → Worker          "I'm alive at <url>", settings, and each voice message to transcribe (the Worker keeps
//                            the OpenAI key, checks the quota and records the usage, exactly like on the site)
//
// Settings (Cloudflare → Variables and Secrets):
//   WA_ALLOWED_EMAILS        who sees the feature, comma separated. Empty: nobody (the feature is hidden).
//   WA_BRIDGE_TOKEN          a long random secret, the same one the bridge has. Without it the feature is off.
//   WA_OPEN_TO_SUBSCRIBERS   "1" opens it to every paying subscriber too (the launch switch; not yet).
//   WA_BRIDGE_URL            optional: a fixed address for the bridge. Otherwise the bridge reports its own
//                            (a new one every time it starts on a home computer, through a Cloudflare quick tunnel).
//
// The bridge only knows each account by an opaque id (sid), never by email.
import { userPlan } from './sso.js';
import { STRONG_WEIGHT, modelIds } from './plans.js';

const ALIVE_MS = 150_000;          // the bridge says hello every minute
const SNAPSHOT_MAX_AGE = 35 * 86400_000;
const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
const HISTORY_KEEP = 200;
export const WA_LANGS = ['', 'he', 'en', 'ar', 'ru', 'fr', 'es', 'de', 'am', 'yi'];
const MODES = ['all', 'only', 'except', 'off'];
const PRIVATE_DELIVER = ['hidden', 'tamlulim', 'chat'];
const GROUP_DELIVER = ['hidden', 'tamlulim', 'chat'];

export const DEFAULT_SETTINGS = {
  enabled: true,
  model: 'fast',
  language: '',
  maxMinutes: 10,
  own: false,
  private: { mode: 'all', deliver: 'hidden', list: [] },
  groups: { mode: 'off', deliver: 'tamlulim', list: [] },
};

// ---------- the Store's part (tables and methods, mixed into the Store like the library) ----------

export function whatsappTables(sql) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS wa_users (
      email TEXT PRIMARY KEY, sid TEXT UNIQUE NOT NULL, settings TEXT, access TEXT, access_ts INTEGER,
      phone TEXT, wa_name TEXT, linked_at INTEGER, updated INTEGER);
    CREATE TABLE IF NOT EXISTS wa_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL, ts INTEGER NOT NULL, chat TEXT, sender TEXT, is_group INTEGER,
      seconds REAL, credits REAL, model TEXT, status TEXT, text TEXT);
    CREATE INDEX IF NOT EXISTS wa_log_email ON wa_log(email, ts);
  `);
}

export const whatsappMethods = {
  waUser(email) {
    let row = this.one('SELECT * FROM wa_users WHERE email = ?', email);
    if (!row) {
      const sid = [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, '0')).join('');
      this.sql.exec('INSERT INTO wa_users (email, sid, updated) VALUES (?, ?, ?)', email, sid, Date.now());
      row = this.one('SELECT * FROM wa_users WHERE email = ?', email);
    }
    return row;
  },
  waBySid(sid) {
    return this.one('SELECT * FROM wa_users WHERE sid = ?', String(sid || ''));
  },
  // The plan as reem.bi last reported it: the bridge works while the user is away from the site.
  waSnapshot(email, access) {
    this.waUser(email);
    this.sql.exec('UPDATE wa_users SET access = ?, access_ts = ? WHERE email = ?', JSON.stringify(access || {}), Date.now(), email);
  },
  waSaveSettings(email, settings) {
    this.waUser(email);
    this.sql.exec('UPDATE wa_users SET settings = ?, updated = ? WHERE email = ?', JSON.stringify(settings), Date.now(), email);
  },
  waLinked(sid, phone, name) {
    this.sql.exec('UPDATE wa_users SET phone = ?, wa_name = ?, linked_at = ? WHERE sid = ?', phone || null, name || null, phone ? Date.now() : null, sid);
  },
  waLog(email, e) {
    this.sql.exec('INSERT INTO wa_log (email, ts, chat, sender, is_group, seconds, credits, model, status, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      email, Date.now(), e.chat || '', e.sender || '', e.isGroup ? 1 : 0, e.seconds || 0, e.credits || 0, e.model || '', e.status, (e.text || '').slice(0, 4000));
    this.sql.exec('DELETE FROM wa_log WHERE email = ? AND id NOT IN (SELECT id FROM wa_log WHERE email = ? ORDER BY id DESC LIMIT ?)', email, email, HISTORY_KEEP);
  },
  waHistory(email, limit = 50) {
    return this.sql.exec('SELECT id, ts, chat, sender, is_group, seconds, credits, model, status, text FROM wa_log WHERE email = ? ORDER BY id DESC LIMIT ?', email, limit).toArray();
  },
  waStats(email, since) {
    return this.one(`SELECT COUNT(*) AS count, COALESCE(SUM(seconds), 0) AS seconds, COALESCE(SUM(credits), 0) AS credits
      FROM wa_log WHERE email = ? AND ts >= ? AND status = 'ok'`, email, since);
  },
  waClearHistory(email) {
    this.sql.exec('DELETE FROM wa_log WHERE email = ?', email);
  },
};

// ---------- who may use it ----------

const listed = (env, email) => (env.WA_ALLOWED_EMAILS || '').toLowerCase().split(/[\s,;]+/).filter(Boolean).includes(email);

function paying(env, user) {
  const { plan, phoneRequired } = userPlan(env, user);
  return !phoneRequired && (plan.unlimited || plan.key !== 'free');
}

/** Whether this user sees the WhatsApp feature at all. */
export function waAllowed(env, user) {
  if (!env.WA_BRIDGE_TOKEN || !user?.email) return false;
  if (listed(env, user.email)) return true;
  return env.WA_OPEN_TO_SUBSCRIBERS === '1' && paying(env, user);
}

// ---------- settings ----------

const jid = s => /^[0-9A-Za-z.:_@-]{5,80}$/.test(String(s || ''));
const cleanText = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, max);

function cleanList(list) {
  const out = [], seen = new Set();
  for (const x of Array.isArray(list) ? list : []) {
    if (!x || !jid(x.id) || seen.has(x.id)) continue;
    seen.add(x.id);
    out.push({ id: x.id, name: cleanText(x.name, 80) });
    if (out.length >= 300) break;
  }
  return out;
}

export function cleanSettings(input, strongAllowed) {
  const s = input && typeof input === 'object' ? input : {};
  const d = DEFAULT_SETTINGS;
  const pick = (v, options, def) => (options.includes(v) ? v : def);
  const p = s.private || {}, g = s.groups || {};
  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : d.enabled,
    model: s.model === 'strong' && strongAllowed ? 'strong' : 'fast',
    language: pick(s.language, WA_LANGS, d.language),
    maxMinutes: Math.max(1, Math.min(30, Math.round(Number(s.maxMinutes)) || d.maxMinutes)),
    own: typeof s.own === 'boolean' ? s.own : d.own,
    private: { mode: pick(p.mode, MODES, d.private.mode), deliver: pick(p.deliver, PRIVATE_DELIVER, d.private.deliver), list: cleanList(p.list) },
    groups: { mode: pick(g.mode, MODES, d.groups.mode), deliver: pick(g.deliver, GROUP_DELIVER, d.groups.deliver), list: cleanList(g.list) },
  };
}

const parse = s => { try { return JSON.parse(s); } catch { return null; } };

// The user as the bridge sees them: the saved reem.bi snapshot, with a plan that ran out since taken away.
function snapshotUser(row) {
  const access = parse(row.access) || {};
  if (access.plan_expires_at && access.plan_expires_at * 1000 < Date.now()) { access.plan = null; access.features = {}; }
  return { email: row.email, access };
}

// ---------- talking to the bridge ----------

async function bridgeUrl(env, store) {
  if (env.WA_BRIDGE_URL) return { url: String(env.WA_BRIDGE_URL).replace(/\/+$/, ''), fixed: true };
  const hello = await store.cacheGet('wa-bridge', ALIVE_MS);
  return hello?.url ? { url: hello.url, version: hello.version } : null;
}

async function callBridge(env, store, path, { method = 'GET', body, timeout = 10000 } = {}) {
  const b = await bridgeUrl(env, store);
  if (!b) return { offline: true };
  try {
    const res = await fetch(b.url + path, {
      method,
      headers: { Authorization: 'Bearer ' + env.WA_BRIDGE_TOKEN, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
    const data = await res.json().catch(() => null);
    // A tunnel whose bridge is down answers with its own error page (502/530), not the bridge's JSON.
    if (!data || (!res.ok && !data.error && res.status >= 500)) return { offline: true };
    return res.ok ? { data } : { error: data.error, message: data.message, status: res.status };
  } catch {
    return { offline: true };
  }
}

// ---------- the site's routes (/api/wa/*), for a signed-in user ----------

const OFFLINE = { error: 'offline', message: 'שירות הוואטסאפ לא פועל כרגע (המחשב שמריץ אותו כבוי). נסו שוב מאוחר יותר' };

export async function waRoute(request, env, url, store, user, h) {
  const { json, entitlement, extraTotals } = h;
  if (!waAllowed(env, user)) return json({ error: 'not_found' }, 404);
  await store.waSnapshot(user.email, user.access);
  const row = await store.waUser(user.email);
  const ent = await entitlement(env, store, user);
  const strongAllowed = !!ent.plan.strong;
  const settings = cleanSettings(parse(row.settings) || DEFAULT_SETTINGS, strongAllowed);
  const path = url.pathname, method = request.method;
  const sid = row.sid;

  if (path === '/api/wa' && method === 'GET') {
    const live = await callBridge(env, store, `/sessions/${sid}`, { timeout: 6000 });
    const used = await store.usedSince(user.email, ent.periodStart);
    const unlimited = !!ent.plan.unlimited;
    const packs = await store.packBalance(user.email, extraTotals(ent).usable);
    return json({
      online: !live.offline,
      session: live.data || null,
      saved: { phone: row.phone, name: row.wa_name, linkedAt: row.linked_at },
      settings,
      strongAllowed,
      strongWeight: STRONG_WEIGHT,
      languages: WA_LANGS,
      remaining: unlimited ? null : Math.max(0, Math.round((ent.plan.credits - used + packs) * 100) / 100),
      month: await store.waStats(user.email, ent.periodStart),
      history: await store.waHistory(user.email, 50),
    });
  }
  if (path === '/api/wa/session' && method === 'GET') {
    const live = await callBridge(env, store, `/sessions/${sid}`, { timeout: 6000 });
    return live.offline ? json(OFFLINE, 503) : json(live.data);
  }
  if (path === '/api/wa/link' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const phone = String(body.phone || '').replace(/\D+/g, '');
    if (body.method === 'code' && !/^[1-9]\d{7,14}$/.test(phone)) {
      return json({ error: 'bad_phone', message: 'מספר הטלפון לא נראה תקין. כתבו אותו עם קידומת המדינה, למשל 972501234567' }, 400);
    }
    if (!(await store.allowEmail('walink:' + user.email, 30))) return json({ error: 'rate_limited', message: 'יותר מדי ניסיונות חיבור היום. נסו שוב מחר' }, 429);
    const r = await callBridge(env, store, `/sessions/${sid}/link`, { method: 'POST', body: { method: body.method === 'code' ? 'code' : 'qr', phone }, timeout: 15000 });
    if (r.offline) return json(OFFLINE, 503);
    if (r.error) return json({ error: r.error, message: r.message || 'החיבור לא הצליח. נסו שוב' }, r.status >= 500 ? 502 : 400);
    return json(r.data);
  }
  if ((path === '/api/wa/cancel' || path === '/api/wa/logout') && method === 'POST') {
    const r = await callBridge(env, store, `/sessions/${sid}/${path.endsWith('logout') ? 'logout' : 'cancel'}`, { method: 'POST' });
    if (path.endsWith('logout') && !r.offline) await store.waLinked(sid, null, null);
    if (r.offline) return json(OFFLINE, 503);
    return r.error ? json({ error: r.error, message: r.message || 'לא הצלחנו' }, 502) : json(r.data);
  }
  if (path === '/api/wa/chats' && method === 'GET') {
    const r = await callBridge(env, store, `/sessions/${sid}/chats`, { timeout: 20000 });
    if (r.offline) return json(OFFLINE, 503);
    return r.error ? json({ error: r.error, message: r.message || 'לא הצלחנו לטעון את השיחות' }, 502) : json(r.data);
  }
  if (path === '/api/wa/settings' && method === 'PUT') {
    const next = cleanSettings(await request.json().catch(() => ({})), strongAllowed);
    await store.waSaveSettings(user.email, next);
    // The bridge also asks on its own; this only makes the change immediate.
    await callBridge(env, store, `/sessions/${sid}/settings`, { method: 'POST', body: { settings: next }, timeout: 4000 });
    return json({ settings: next });
  }
  if (path === '/api/wa/history' && method === 'DELETE') {
    await store.waClearHistory(user.email);
    return json({ ok: true });
  }
  return json({ error: 'not_found' }, 404);
}

// ---------- the bridge's routes (/api/wa/bridge/*), with the shared secret ----------

function bridgeAuthorized(request, env) {
  const t = env.WA_BRIDGE_TOKEN || '';
  const got = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
  if (!t || got.length !== t.length) return false;
  let diff = 0;
  for (let i = 0; i < t.length; i++) diff |= t.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

export async function waBridgeRoute(request, env, url, store, h) {
  const { json, entitlement, extraTotals } = h;
  if (!bridgeAuthorized(request, env)) return json({ error: 'unauthorized' }, 401);
  const path = url.pathname, method = request.method;

  if (path === '/api/wa/bridge/hello' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    let u;
    try { u = new URL(String(body.url || '')); } catch { u = null; }
    if (!env.WA_BRIDGE_URL && (!u || (u.protocol !== 'https:' && !(u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname))))) {
      return json({ error: 'bad_url', message: 'the bridge needs a public https address' }, 400);
    }
    if (u) await store.cachePut('wa-bridge', { url: u.origin, version: cleanText(body.version, 20) });
    return json({ ok: true });
  }

  const sid = url.searchParams.get('sid') || '';
  const row = await store.waBySid(sid);
  if (!row) return json({ error: 'unknown_session' }, 404);
  const user = snapshotUser(row);
  const allowed = !!env.WA_BRIDGE_TOKEN && (listed(env, row.email) || (env.WA_OPEN_TO_SUBSCRIBERS === '1' && paying(env, user)));

  if (path === '/api/wa/bridge/settings' && method === 'GET') {
    const ent = await entitlement(env, store, user);
    return json({ allowed, settings: cleanSettings(parse(row.settings) || DEFAULT_SETTINGS, !!ent.plan.strong) });
  }
  if (path === '/api/wa/bridge/linked' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    await store.waLinked(sid, body.phone ? String(body.phone).replace(/\D+/g, '').slice(0, 16) : null, cleanText(body.name, 80));
    return json({ ok: true });
  }
  if (path === '/api/wa/bridge/transcribe' && method === 'POST') {
    return transcribeVoice(request, env, url, store, row, user, allowed, { json, entitlement, extraTotals });
  }
  return json({ error: 'not_found' }, 404);
}

async function transcribeVoice(request, env, url, store, row, user, allowed, { json, entitlement, extraTotals }) {
  const meta = {
    chat: cleanText(url.searchParams.get('chat'), 80),
    sender: cleanText(url.searchParams.get('sender'), 80),
    isGroup: url.searchParams.get('group') === '1',
  };
  const fail = async (status, error, message, extra = {}) => {
    request.body?.cancel().catch(() => {});
    await store.waLog(row.email, { ...meta, ...extra, status: error });
    return json({ error, message }, status);
  };
  if (!allowed) return fail(403, 'not_allowed', 'השירות לא פעיל בחשבון הזה');
  if (!row.access_ts || Date.now() - row.access_ts > SNAPSHOT_MAX_AGE) {
    return fail(403, 'stale', 'כדי להמשיך לתמלל, היכנסו לאתר תמלולי פעם אחת (פרטי המנוי מתעדכנים כך)');
  }
  if (!env.OPENAI_API_KEY) return fail(500, 'not_configured', 'מפתח OpenAI לא הוגדר');
  const ent = await entitlement(env, store, user);
  if (ent.phoneRequired) return fail(403, 'phone_required', 'כדי לתמלל צריך לאמת מספר טלפון בחשבון');
  const settings = cleanSettings(parse(row.settings) || DEFAULT_SETTINGS, !!ent.plan.strong);
  const kind = settings.model;
  const seconds = Math.max(1, Math.min(3600, Number(url.searchParams.get('seconds')) || 0));
  if (seconds > settings.maxMinutes * 60) return fail(413, 'too_long', 'ההודעה ארוכה מהמגבלה שהגדרתם', { seconds });
  const length = Number(request.headers.get('Content-Length'));
  if (!request.body || length > MAX_AUDIO_BYTES) return fail(400, 'bad_audio', 'קובץ שמע חסר או גדול מדי', { seconds });
  const audio = await request.arrayBuffer();
  if (!audio.byteLength || audio.byteLength > MAX_AUDIO_BYTES) return fail(400, 'bad_audio', 'קובץ שמע חסר או גדול מדי', { seconds });

  const credits = (seconds / 60) * (kind === 'strong' ? STRONG_WEIGHT : 1);
  const reservation = await store.reserve(row.email, ent.periodStart, ent.plan.credits, kind, seconds, credits, extraTotals(ent).usable);
  if (!reservation.ok) return fail(402, 'quota', 'נגמרו דקות התמלול בחשבון. אפשר להוסיף דקות באתר תמלולי', { seconds, model: kind });

  try {
    const form = new FormData();
    form.set('model', modelIds(env)[kind]);
    form.set('response_format', 'json');
    if (settings.language) form.set('language', settings.language);
    const type = (request.headers.get('Content-Type') || 'audio/ogg').split(';')[0];
    form.set('file', new File([audio], 'voice.ogg', { type }));
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + env.OPENAI_API_KEY }, body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || 'OpenAI ' + res.status);
    const text = String(data.text || '').trim();
    await store.waLog(row.email, { ...meta, seconds, credits, model: kind, status: 'ok', text });
    const used = await store.usedSince(row.email, ent.periodStart);
    const packs = await store.packBalance(row.email, extraTotals(ent).usable);
    return json({ text, model: kind, credits, remaining: ent.plan.unlimited ? null : Math.max(0, Math.round((ent.plan.credits - used + packs) * 100) / 100) });
  } catch (e) {
    await store.release(reservation.id);
    await store.waLog(row.email, { ...meta, seconds, model: kind, status: 'failed' });
    console.error('whatsapp transcription failed', e.message);
    return json({ error: 'transcription_failed', message: 'התמלול נכשל' }, 502);
  }
}
