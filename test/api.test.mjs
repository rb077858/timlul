// Integration tests: runs the built Worker in Miniflare with every outside
// service (reem.bi, OpenAI, Resend) mocked. `npm test` builds first.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { encodeWav, planChunks, SAMPLE_RATE } from '../public/audio.js';

const calls = [];
let openaiFails = false;

// reem.bi: the plans of the site and each user's access, as /api/userinfo reports them.
const PLANS = {
  'timlul:free': { name: 'חינם', features: { minutes: 10, strong: false, email: false } },
  'timlul:basic': { name: 'Basic', features: { minutes: 180, strong: true, email: true } },
  'timlul:pro': { name: 'Pro', features: { minutes: 700 } },
  'timlul:team': { name: 'צוות', features: { minutes: 5000, strong: true, email: true } },
  'timlul:business': { name: 'Premium', features: { minutes: 3, strong: true, email: true } },
  'timlul:unlimited': { name: 'ללא הגבלה', features: { unlimited: true } },
};
const dash = {}; // email -> { plan, expires, override, subscription, packs, bonus, affiliate }
// reem.bi's packs: the business plan may buy them; userinfo reports the minutes bought in total.
const PACK_PLANS = ['timlul:business'];

function accessFor(email) {
  const a = dash[email] || {};
  // plan: null = the site has no plan for new users (no free plan).
  const planId = a.plan === null ? null : a.plan || 'timlul:free';
  return {
    status: 'active',
    plan: planId ? { id: planId, name: PLANS[planId].name } : null,
    plan_expires_at: a.expires || null,
    features: { ...(planId ? PLANS[planId].features : {}), ...(a.override || {}) },
    subscription: a.subscription || null,
    packs: { eligible: PACK_PLANS.includes(planId), totals: a.packs ? { minutes: a.packs } : {}, count: a.packs ? 1 : 0 },
    rewards: { totals: { ...(a.bonus ? { minutes: a.bonus } : {}), ...(a.addons || {}) }, count: a.bonus ? 1 : 0 },
    affiliate: a.affiliate || null,
    affiliate_program: a.program || null, partner_offer: a.offer || null,
    ...(a.phone ? { phone_blocked: true, phone_restricted: true, plan: null, features: {} } : {}),
  };
}

async function mock(req) {
  const url = new URL(req.url);
  const auth = req.headers.get('authorization') || '';
  calls.push({ url: req.url, method: req.method });
  if (url.host === 'login.reembir.com' && url.pathname === '/api/userinfo') {
    const m = auth.match(/^Bearer tok-(.+)$/);
    if (!m) return new Response('no', { status: 401 });
    const email = m[1].toLowerCase();
    return Response.json({ user: { id: 'u-' + email, email: email.toUpperCase(), name: 'Test' }, access: accessFor(email) });
  }
  if (url.host === 'api.openai.com' && url.pathname === '/v1/organization/costs') {
    // The Costs API (admin key): $1.40 today.
    if (auth !== 'Bearer sk-admin') return Response.json({ error: { message: 'bad key' } }, { status: 401 });
    const today = Math.floor(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()) / 1000);
    return Response.json({ data: [{ start_time: today, end_time: today + 86400, results: [{ amount: { value: 1.4, currency: 'usd' } }] }], has_more: false });
  }
  if (url.host === 'api.openai.com' && url.pathname.startsWith('/v1/files')) {
    if (req.method === 'DELETE') { deletedFiles.push(url.pathname.split('/').pop()); return Response.json({ deleted: true }); }
    const text = await req.text();
    if (!/name="purpose"\r\n\r\nuser_data/.test(text)) return Response.json({ error: { message: 'no purpose' } }, { status: 400 });
    return Response.json({ id: 'file-' + (++fileN) });
  }
  if (url.host === 'api.openai.com' && url.pathname === '/v1/responses') {
    const body = await req.json();
    if (body.text?.format?.name === 'translation') {
      translateCalls.push(body);
      if (translateMode === 'fail') return Response.json({ error: { message: 'boom' } }, { status: 500 });
      const items = JSON.parse(body.input[0].content[0].text);
      const out = translateMode === 'short' ? items.slice(1) : items.map(x => (x ? 'EN:' + x : ''));
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ items: out }) }] }], usage: { input_tokens: 800, output_tokens: 900 } });
    }
    summaryCalls.push(body);
    if (openaiFails) return Response.json({ error: { message: 'boom' } }, { status: 500 });
    return Response.json({ status: 'completed', output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text: '## סיכום\n- נקודה ראשונה' }] }],
      usage: { input_tokens: 3000, output_tokens: 1000 } });
  }
  if (url.host === 'yt.example.com') {
    ytCalls.push({ url: req.url, auth });
    if (auth !== 'Bearer yt-secret') return Response.json({ error: 'unauthorized' }, { status: 401 });
    const v = url.searchParams.get('v');
    if (v === 'LONGLONGLON') return Response.json({ error: 'too_long' }, { status: 422 });
    return new Response(new Uint8Array([1, 2, 3, 4, 5]), { headers: { 'content-type': 'audio/mp4', 'x-title': encodeURIComponent('שיעור ביוטיוב'), 'x-duration': '95' } });
  }
  if (url.host === 'api.openai.com' && url.pathname === '/v1/audio/transcriptions' && (req.headers.get('content-type') || '').includes('multipart') && diarizeMode) {
    const form = await req.formData();
    diarizeCalls.push({ fields: [...form.keys()], model: form.get('model'), format: form.get('response_format'), names: form.getAll('known_speaker_names[]'), refs: form.getAll('known_speaker_references[]'), language: form.get('language') });
    if (diarizeMode === 'refuse-known' && form.getAll('known_speaker_names[]').length) return Response.json({ error: { message: 'bad known speakers' } }, { status: 400 });
    return Response.json({ text: 'שלום מה נשמע טוב תודה', segments: [
      { type: 'transcript.text.segment', speaker: 'A', start: 0, end: 4, text: ' שלום מה נשמע ' },
      { type: 'transcript.text.segment', speaker: 'B', start: 4, end: 6, text: 'טוב תודה' },
    ] });
  }
  if (url.host === 'api.openai.com') {
    const body = new Uint8Array(await req.arrayBuffer());
    calls.at(-1).body = body;
    calls.at(-1).contentType = req.headers.get('content-type');
    if (openaiFails) return Response.json({ error: { message: 'boom' } }, { status: 500 });
    return Response.json({ text: ' שלום עולם ' });
  }
  if (url.host === 'drive.google.com' && url.pathname === '/drive/folders/FOLDERaaaaaaaa1') {
    const rows = [['FILEaaaaaaaaa1', ['P'], 'שיעור 1.mp3', 'audio/mpeg'], ['FILEaaaaaaaaa2', ['P'], 'שיעור & 2.m4a', 'audio/x-m4a'], ['PDFaaaaaaaaaaa', ['P'], 'סיכום.pdf', 'application/pdf'], ['FOLDERaaaaaaaa2', ['P'], 'חלק ב', 'application/vnd.google-apps.folder']];
    const enc = JSON.stringify([rows, null]).replace(/[\\'\u0080-￿]/g, c => (c === '\\' ? '\\\\' : c === "'" ? '\\x27' : '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
    return new Response(`<html><head><title>שיעורים - Google Drive</title></head><body><script>window['_DRIVE_ivd'] = '${enc}';</script></body></html>`, { headers: { 'content-type': 'text/html' } });
  }
  if (url.host === 'drive.google.com' && url.pathname === '/embeddedfolderview') {
    const id = url.searchParams.get('id');
    const entry = (eid, name, folder) => `<div class="flip-entry" id="entry-${eid}" tabindex="0"><a href="https://drive.google.com/${folder ? 'drive/folders/' + eid : 'file/d/' + eid + '/view'}?usp=drive_web"><div class="flip-entry-info"><div class="flip-entry-title">${name}</div></div></a></div>`;
    if (id === 'FOLDERaaaaaaaa1') return new Response(`<html><head><title>שיעורים - Google Drive</title></head><body>${entry('FILEaaaaaaaaa1', 'שיעור 1.mp3')}${entry('FILEaaaaaaaaa2', 'שיעור &amp; 2.m4a')}${entry('FILEaaaaaaaaa3', 'סיכום.pdf')}${entry('FOLDERaaaaaaaa2', 'חלק ב', true)}</body></html>`, { headers: { 'content-type': 'text/html' } });
    if (id === 'FOLDERaaaaaaaa2') return new Response(`<html><head><title>חלק ב - Google Drive</title></head><body>${entry('FILEaaaaaaaaa4', 'שיעור 3.wav')}</body></html>`, { headers: { 'content-type': 'text/html' } });
    return new Response('nope', { status: 404 });
  }
  if (url.host === 'drive.usercontent.google.com' && url.pathname === '/download') {
    const id = url.searchParams.get('id');
    if (id === 'FILEprivateaaa') return new Response('<html>sign in</html>', { headers: { 'content-type': 'text/html' } });
    driveCalls.push(id);
    return new Response(new Uint8Array([9, 8, 7]), { headers: { 'content-type': 'audio/mpeg', 'content-disposition': `attachment; filename="x.mp3"; filename*=UTF-8''${encodeURIComponent('שיעור ' + id.slice(-1) + '.mp3')}`, 'content-length': '3' } });
  }
  if (url.host === 'login.reembir.com' && url.pathname === '/api/email/me') {
    if (!/^Bearer tok-/.test(auth)) return Response.json({ message: 'no' }, { status: 401 });
    calls.at(-1).json = await req.json();
    calls.at(-1).auth = auth;
    return Response.json({ ok: true, to: auth.slice(11) });
  }
  return new Response('unexpected ' + req.url, { status: 599 });
}

let fileN = 0;
const translateCalls = [];
let translateMode = null;
const ytCalls = [];
const driveCalls = [];
const diarizeCalls = [];
let diarizeMode = null;
const deletedFiles = [];
const summaryCalls = [];
let mf;
before(async () => {
  mf = new Miniflare({
    modules: true,
    scriptPath: 'dist/index.js',
    compatibilityDate: '2025-09-01',
    durableObjects: { STORE: { className: 'Store', useSQLite: true } },
    bindings: {
      OPENAI_API_KEY: 'sk-test', ADMIN_EMAILS: 'boss@example.com', OPENAI_ADMIN_KEY: 'sk-admin',
      YT_AUDIO_URL: 'https://yt.example.com/', YT_AUDIO_TOKEN: 'yt-secret',
    },
    serviceBindings: { ASSETS: () => new Response('asset') },
    outboundService: mock,
  });
});
after(() => mf?.dispose());

const BASE = 'http://localhost';
const as = email => ({ Authorization: 'Bearer tok-' + email });
const post = (path, email, body) => mf.dispatchFetch(BASE + path, {
  method: 'POST', headers: { ...as(email), 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
});

function tone(seconds) {
  const n = Math.round(seconds * SAMPLE_RATE);
  const s = new Float32Array(n);
  for (let i = 0; i < n; i++) s[i] = 0.3 * Math.sin(i / 5);
  return s;
}

async function wav(seconds) {
  return new Uint8Array(await encodeWav(tone(seconds), 0, Math.round(seconds * SAMPLE_RATE)).arrayBuffer());
}

async function transcribe(email, seconds, model = 'fast', bytes) {
  const body = bytes || await wav(seconds);
  return mf.dispatchFetch(`${BASE}/api/transcribe?model=${model}&lang=he&prompt=${encodeURIComponent('רשימת מילים')}`, {
    method: 'POST', headers: { ...as(email), 'Content-Type': 'audio/wav', 'Content-Length': String(body.byteLength) }, body,
  });
}

const me = async (email, fresh) => (await mf.dispatchFetch(BASE + '/api/me' + (fresh ? '?fresh=1' : ''), { headers: as(email) })).json();

test('config is public and assets fall through', async () => {
  const c = await (await mf.dispatchFetch(BASE + '/api/config')).json();
  assert.equal(c.ssoClientId, 'timlul');
  assert.equal(c.planDefaults.free.credits, 0, 'no free plan: only the welcome gift');
  assert.equal(await (await mf.dispatchFetch(BASE + '/')).text(), 'asset');
});

test('requires login', async () => {
  assert.equal((await mf.dispatchFetch(BASE + '/api/me')).status, 401);
  assert.equal((await mf.dispatchFetch(BASE + '/api/me', { headers: { Authorization: 'Bearer nope-123456789' } })).status, 401);
  for (const old of ['/api/subscription/activate', '/api/coupon/check']) {
    assert.equal((await post(old, 'a@example.com')).status, 404, 'billing moved to reem.bi');
  }
});

test('free plan: quota, fast model only, streaming to OpenAI', async () => {
  const user = 'a@example.com';
  let m = await me(user);
  assert.equal(m.plan.key, 'free');
  assert.equal(m.remaining, 10);
  assert.deepEqual(m.features, { strong: false, email: false, diarize: false, translate: true });

  let res = await transcribe(user, 60);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).text, 'שלום עולם');
  const call = calls.findLast(c => c.url.includes('openai'));
  const bodyText = new TextDecoder('latin1').decode(call.body);
  assert.match(call.contentType, /^multipart\/form-data; boundary=/);
  assert.match(bodyText, /name="model"\r\n\r\ngpt-4o-mini-transcribe\r\n/);
  assert.match(bodyText, /name="language"\r\n\r\nhe\r\n/);
  assert.ok(call.body.byteLength > 60 * 32000, 'whole file was forwarded');
  assert.ok(bodyText.endsWith('--\r\n'));

  assert.equal((await transcribe(user, 30, 'strong')).status, 403, 'accurate model is for paid plans');
  assert.equal((await transcribe(user, 240)).status, 200);
  assert.equal((await me(user)).used, 5);
  assert.equal((await transcribe(user, 360)).status, 402);
  assert.equal((await me(user)).used, 5);
});

test('free plan cannot email; paid plans can', async () => {
  const send = email => post('/api/email', email, { text: 'תמלול לדוגמה', filename: 'meeting' });
  assert.equal((await send('d@example.com')).status, 403);
  dash['d2@example.com'] = { plan: 'timlul:basic' };
  const res = await send('d2@example.com');
  assert.equal(res.status, 200);
  const call = calls.findLast(c => c.url.includes('/api/email/me'));
  const sent = call.json;
  assert.equal(call.auth, 'Bearer tok-d2@example.com', 'sent as the user, so reem.bi mails only them');
  assert.equal(sent.to, undefined);
  assert.equal(sent.attachments[0].filename, 'meeting.txt');
  assert.equal(Buffer.from(sent.attachments[0].content, 'base64').toString('utf8'), '﻿תמלול לדוגמה');
});

test('a user whose phone is not verified (reem.bi holds the plans back) has no minutes and cannot transcribe', async () => {
  dash['ph@example.com'] = { phone: true, bonus: 30, packs: 50 };
  const m = await me('ph@example.com');
  assert.equal(m.phoneRequired, true);
  assert.equal(m.remaining, 0, 'not even the gift minutes');
  const r = await post('/api/summarize', 'ph@example.com', { text: 'שלום' });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error, 'phone_required');
  assert.equal((await mf.dispatchFetch(BASE + '/api/library', { headers: as('ph@example.com') })).status, 200, 'the saved library still opens');
});

test('the plan, its minutes and its features come from reem.bi', async () => {
  const exp = Math.floor(Date.now() / 1000) + 10 * 86400;
  dash['e@example.com'] = { plan: 'timlul:pro', expires: exp, subscription: { status: 'ACTIVE', plan_id: 'timlul:pro', paid_until: exp } };
  let m = await me('e@example.com');
  assert.equal(m.plan.key, 'pro');
  assert.equal(m.plan.name, 'Pro');
  assert.equal(m.plan.credits, 700, 'minutes from the plan JSON');
  assert.deepEqual(m.features, { strong: true, email: true, diarize: true, translate: true }, 'defaults for pro');
  assert.equal(m.planExpiresAt, exp * 1000);
  assert.equal(m.subscription.status, 'ACTIVE');
  assert.equal((await transcribe('e@example.com', 60, 'strong')).status, 200);

  dash['f@example.com'] = { plan: 'timlul:team' };
  m = await me('f@example.com');
  assert.equal(m.plan.credits, 5000, 'a plan created only in the dashboard works too');

  dash['g@example.com'] = { override: { minutes: 50, email: true } };
  m = await me('g@example.com');
  assert.equal(m.plan.credits, 50, 'personal permissions');
  assert.deepEqual(m.features, { strong: false, email: true, diarize: false, translate: true });

  // After paying, the site asks with ?fresh=1 and sees the new plan right away.
  dash['g@example.com'] = { plan: 'timlul:basic' };
  assert.equal((await me('g@example.com')).plan.credits, 50, 'cached for a minute');
  assert.equal((await me('g@example.com', true)).plan.credits, 180);
});

test('unlimited: the hidden plan or a personal permission', async () => {
  dash['vip@example.com'] = { plan: 'timlul:unlimited' };
  let m = await me('vip@example.com');
  assert.equal(m.unlimited, true);
  assert.equal(m.plan.name, 'ללא הגבלה');
  assert.equal(m.remaining, null);
  assert.deepEqual(m.features, { strong: true, email: true, diarize: true, translate: true });
  for (let i = 0; i < 4; i++) assert.equal((await transcribe('vip@example.com', 5 * 60, 'strong')).status, 200);
  assert.equal((await me('vip@example.com')).used, 40, 'usage is still recorded for the cost stats');

  dash['vip2@example.com'] = { override: { minutes: -1 } };
  assert.equal((await me('vip2@example.com')).unlimited, true);
  assert.equal((await me('a@example.com')).unlimited, false);
});

test('rejects audio that is not the expected WAV', async () => {
  const bytes = await wav(5);
  new DataView(bytes.buffer).setUint16(22, 2, true); // claim stereo
  assert.equal((await transcribe('b@example.com', 5, 'fast', bytes)).status, 400);
});

test('failed transcription is not charged', async () => {
  openaiFails = true;
  const res = await transcribe('c@example.com', 60);
  openaiFails = false;
  assert.equal(res.status, 502);
  assert.equal((await me('c@example.com')).used, 0);
});

test('packs bought in reem.bi: used after the monthly quota, only on the plan they are for', async () => {
  const user = 'biz@example.com';
  dash[user] = { plan: 'timlul:business' };
  let m = await me(user);
  assert.deepEqual(m.packs, { allowed: true, balance: 0, usable: 0, bonus: 0 });
  assert.equal(m.remaining, 3);

  // Bought 100 minutes (reem.bi reports it; the site asks fresh right after paying).
  dash[user].packs = 100;
  m = await me(user, true);
  assert.deepEqual(m.packs, { allowed: true, balance: 100, usable: 100, bonus: 0 });
  assert.equal(m.remaining, 103);
  assert.equal(m.planRemaining, 3);

  // 2 minutes from the quota; then 2 minutes accurate = 4: 1 from the quota, 3 from the pack.
  assert.equal((await transcribe(user, 120)).status, 200);
  assert.equal((await transcribe(user, 120, 'strong')).status, 200);
  m = await me(user);
  assert.equal(m.used, 3);
  assert.equal(m.planRemaining, 0);
  assert.deepEqual(m.packs, { allowed: true, balance: 97, usable: 97, bonus: 0 });
  assert.equal(m.remaining, 97);

  // A failed transcription gives the pack minutes back.
  openaiFails = true;
  assert.equal((await transcribe(user, 60)).status, 502);
  openaiFails = false;
  assert.equal((await me(user)).packs.balance, 97);

  // Another pack adds up with what's left.
  dash[user].packs = 400;
  assert.equal((await me(user, true)).packs.balance, 397);

  // Off the business plan the pack minutes are kept but can't be used.
  dash[user].plan = 'timlul:basic';
  m = await me(user, true);
  assert.deepEqual(m.packs, { allowed: false, balance: 397, usable: 0, bonus: 0 });
  assert.equal(m.remaining, m.planRemaining);
  dash[user].plan = 'timlul:free';
  await me(user, true);
  assert.equal((await transcribe(user, 11 * 60)).status, 402, 'the free quota is 10 and packs are frozen');
  dash[user].plan = 'timlul:business';
  assert.equal((await me(user, true)).remaining, 397, 'back with the plan');
});

test('partner program: gift minutes work on every plan, and a partner sees their link', async () => {
  const user = 'friend@example.com';
  dash[user] = { plan: 'timlul:free', override: { minutes: 1 }, bonus: 5 };
  let m = await me(user);
  assert.deepEqual(m.packs, { allowed: false, balance: 5, usable: 5, bonus: 5 });
  assert.equal(m.remaining, 6);
  assert.equal(m.affiliate, null);
  assert.equal((await transcribe(user, 3 * 60)).status, 200, '1 from the quota, 2 from the gift');
  m = await me(user);
  assert.equal(m.packs.usable, 3);
  assert.equal((await transcribe(user, 4 * 60)).status, 402, 'only 3 left');

  // A business user with packs and gift minutes; off the plan only the gift part is usable.
  const biz = 'bizfriend@example.com';
  dash[biz] = { plan: 'timlul:business', override: { minutes: 0 }, packs: 100, bonus: 50 };
  m = await me(biz);
  assert.deepEqual(m.packs, { allowed: true, balance: 150, usable: 150, bonus: 50 });
  dash[biz].plan = 'timlul:basic';
  dash[biz].override = { minutes: 0 };
  m = await me(biz, true);
  assert.deepEqual(m.packs, { allowed: false, balance: 150, usable: 50, bonus: 50 });
  assert.equal(m.remaining, 50);

  assert.equal(m.partnerProgram, null, 'no program');
  dash[user].program = { self_join: false, label: 'מתנה: 30 דקות', reward: { minutes: 300 }, reward_on: 'paid' };
  assert.equal((await me(user, true)).partnerProgram, null, 'the program is on, but joining is by the admin');
  dash[user].program.self_join = true;
  assert.deepEqual((await me(user, true)).partnerProgram, { label: 'מתנה: 30 דקות', rewardMinutes: 300, rewardOn: 'paid' });

  assert.equal((await me(user, true)).partnerDisplay, null, 'an older reem.bi: the plain texts');
  dash[user].offer = { code: 'DANA', type: 'percent', label: 'x', expires_at: 1800000000 };
  assert.deepEqual((await me(user, true)).partnerOffer, { code: 'DANA', expiresAt: 1800000000000 });
  const display = { join: { title: 'x', friend: { what: 'מתנה: 30 דקות', when: 'מיד עם ההרשמה' }, partner: null }, mine: { stats: false } };
  dash[user].program.display = display;
  assert.deepEqual((await me(user, true)).partnerDisplay, display, 'what the dashboard chose reaches the page');
  dash[user].affiliate = { code: 'DANA', link: 'https://login.reembir.com/join/DANA', active: true, referrals: 2, paid: 1 };
  m = await me(user, true);
  assert.equal(m.affiliate.link, 'https://login.reembir.com/join/DANA');
});

test('no free plan: a new user has only the welcome gift, fast model, no email', async () => {
  const user = 'newcomer@example.com';
  dash[user] = { plan: null, bonus: 10 };
  let m = await me(user);
  assert.equal(m.plan.name, 'ללא מנוי');
  assert.equal(m.plan.credits, 0);
  assert.equal(m.remaining, 10);
  assert.deepEqual(m.features, { strong: false, email: false, diarize: false, translate: true });
  assert.equal((await transcribe(user, 60, 'strong')).status, 403, 'fast model only');
  assert.equal((await transcribe(user, 9 * 60)).status, 200);
  m = await me(user);
  assert.equal(m.remaining, 1);
  const res = await transcribe(user, 2 * 60);
  assert.equal(res.status, 402);
  assert.match((await res.json()).message, /נגמרו דקות המתנה/);

  dash['nogift@example.com'] = { plan: null };
  assert.equal((await me('nogift@example.com')).remaining, 0);
  assert.equal((await transcribe('nogift@example.com', 30)).status, 402);
});

test('AI summaries: levels per plan, files, and paid from the quota by what they cost', async () => {
  const summarize = (who, body) => post('/api/summarize', who, body);
  const upload = (who, type = 'application/pdf', bytes = 1000) => mf.dispatchFetch(BASE + '/api/summary/file', {
    method: 'POST', headers: { ...as(who), 'Content-Type': type, 'Content-Length': String(bytes), 'X-Filename': encodeURIComponent('מצגת.pdf') }, body: new Uint8Array(bytes),
  });
  const T = [{ title: 'שיעור 1', text: 'שלום '.repeat(200) }];

  // No plan: one small trial summary, short styles only, from the welcome gift.
  const fresh = 'trial@example.com';
  dash[fresh] = { plan: null, bonus: 10 };
  let m = await me(fresh);
  assert.deepEqual([m.summary.level, m.summary.trialLeft], [0, true]);
  assert.equal((await summarize(fresh, { style: 'lesson', texts: T })).status, 403);
  let r = await summarize(fresh, { style: 'short', texts: T });
  assert.equal(r.status, 200);
  const out = await r.json();
  assert.equal(out.text, '## סיכום\n- נקודה ראשונה');
  assert.equal(out.credits, 1, '$0.00275 → 1 credit of $0.003');
  assert.equal(summaryCalls.at(-1).model, 'gpt-5-mini');
  assert.equal(summaryCalls.at(-1).max_output_tokens, 3000, 'a small trial');
  m = await me(fresh);
  assert.equal(m.remaining, 9);
  assert.equal(m.summary.trialLeft, false);
  assert.equal((await summarize(fresh, { style: 'short', texts: T })).status, 403, 'once');

  // Basic: summaries, no files, one transcript.
  const basic = 'sumbasic@example.com';
  dash[basic] = { plan: 'timlul:basic' };
  assert.equal((await upload(basic)).status, 403);
  assert.equal((await summarize(basic, { style: 'questions', texts: T })).status, 403);
  assert.equal((await summarize(basic, { style: 'bullets', texts: [...T, ...T] })).status, 403);
  assert.equal((await summarize(basic, { style: 'bullets', texts: T })).status, 200);

  // Pro: every style, but no files (Premium only).
  const pro = 'sumpro@example.com';
  dash[pro] = { plan: 'timlul:pro' };
  assert.equal((await upload(pro)).status, 403, 'files are Premium only');
  assert.equal((await summarize(pro, { style: 'lesson', texts: T })).status, 200);
  assert.equal((await summarize(pro, { style: 'lesson', texts: T, extra: [{ name: 'notes.txt', text: 'x' }] })).status, 403);

  // Premium: the lecture's slides; the file is deleted after; only its owner can use it.
  const prem = 'sumprem@example.com';
  dash[prem] = { plan: 'timlul:business', override: { minutes: 100 } };
  assert.equal((await upload(prem, 'application/zip')).status, 400);
  const f = await (await upload(prem)).json();
  assert.match(f.id, /^file-/);
  assert.equal((await summarize(basic, { style: 'bullets', texts: T, files: [f.id] })).status, 403);
  assert.equal((await summarize(prem, { style: 'lesson', texts: T, files: [f.id], pages: 101 })).status, 403, '100 pages');
  r = await summarize(prem, { style: 'lesson', texts: T, files: [f.id], pages: 12, extra: [{ name: 'notes.pptx', text: 'שקף 1' }] });
  assert.equal(r.status, 200);
  const content = summaryCalls.at(-1).input[0].content;
  assert.deepEqual(content.map(c => c.type), ['input_text', 'input_text', 'input_file']);
  assert.equal(content[2].file_id, f.id);
  assert.ok(deletedFiles.includes(f.id), 'deleted at OpenAI right after');
  assert.equal((await summarize(prem, { style: 'lesson', texts: T, files: [f.id] })).status, 400, 'gone');

  // Business: several transcripts together.
  const biz = 'sumbiz@example.com';
  dash[biz] = { plan: 'timlul:business', override: { minutes: 100 } };
  assert.equal((await summarize(biz, { style: 'terms', texts: [...T, ...T, ...T] })).status, 200);

  // A failed summary costs nothing; no minutes left, no summary.
  openaiFails = true;
  const before = (await me(biz)).used;
  assert.equal((await summarize(biz, { style: 'short', texts: T })).status, 502);
  openaiFails = false;
  assert.equal((await me(biz)).used, before);
  dash['broke@example.com'] = { plan: 'timlul:basic', override: { minutes: 0 } };
  assert.equal((await summarize('broke@example.com', { style: 'short', texts: T })).status, 402);
});

test('out of minutes: business users are told about packs, others are not', async () => {
  dash['biz2@example.com'] = { plan: 'timlul:business' };
  let res = await transcribe('biz2@example.com', 4 * 60);
  assert.equal(res.status, 402);
  assert.match((await res.json()).message, /חבילת דקות/);
  assert.equal((await me('biz2@example.com')).used, 0, 'nothing charged');

  dash['pro2@example.com'] = { plan: 'timlul:pro', override: { minutes: 1 } };
  res = await transcribe('pro2@example.com', 2 * 60);
  assert.equal(res.status, 402);
  assert.doesNotMatch((await res.json()).message, /חבילת/);

  dash['vip@example.com'] = { plan: 'timlul:unlimited' };
  assert.equal((await me('vip@example.com')).packs.allowed, false, 'unlimited never needs packs');
});

test('admin manifest for the reem.bi dashboard, with CORS only for login.reembir.com', async () => {
  const admin = 'boss@example.com';
  const SSO = 'https://login.reembir.com';
  const pre = await mf.dispatchFetch(BASE + '/api/admin/manifest', {
    method: 'OPTIONS', headers: { Origin: SSO, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' },
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), SSO);

  const res = await mf.dispatchFetch(BASE + '/api/admin/manifest', { headers: { ...as(admin), Origin: SSO } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), SSO);
  const m = await res.json();
  assert.equal(m.version, 2);
  assert.equal(m.stats.find(s => s.label === 'עלות OpenAI החודש').value, '$1.40', 'from the Costs API');
  const items = m.sections.flatMap(x => x.items);
  assert.equal(items.find(i => i.label === 'דקות מחבילות ומתנות').value, 15, '14 minutes of transcription and 1 for the trial summary');
  assert.equal(items.find(i => i.type === 'note').tone, 'warn', 'balance unknown yet');
  assert.equal(items.find(i => i.type === 'chart').labels.length, 30);
  assert.deepEqual(m.finance, { cost_month_usd: 1.4, cost_30d_usd: 1.4, source: 'openai', usd_ils: 3.2 });
  assert.ok(m.checks.find(c => c.label === 'OPENAI_API_KEY').ok);
  assert.ok(m.checks.find(c => c.label === 'OPENAI_ADMIN_KEY').ok);
  assert.equal(m.coupons, undefined, 'coupons are managed by reem.bi now');
  assert.ok(m.lists[0].items.some(i => i.title === 'vip@example.com'));

  // The balance: typed in, then a top-up; what's left and how long it lasts.
  const action = (id, body, who = admin) => mf.dispatchFetch(BASE + '/api/admin/actions/' + id, {
    method: 'POST', headers: { ...as(who), Origin: SSO, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await action('openai-topup', { usd: 5 })).status, 400, 'balance first');
  assert.equal((await action('openai-balance', { usd: 'x' })).status, 400);
  assert.equal((await action('openai-balance', { usd: 10 }, 'a@example.com')).status, 403);
  assert.equal((await action('openai-balance', { usd: 10 })).status, 200);
  const top = await action('openai-topup', { usd: 5 });
  assert.equal(top.headers.get('access-control-allow-origin'), SSO);
  assert.match((await top.json()).message, /\$5\.00/);
  const m2 = await (await mf.dispatchFetch(BASE + '/api/admin/manifest', { headers: { ...as(admin), Origin: SSO } })).json();
  const meter = m2.sections[0].items.find(i => i.type === 'meter');
  assert.equal(meter.max, 15);
  assert.equal(meter.display, '$15.00', 'nothing spent since the reading');
  assert.match(meter.sub, /150 ימים/, '$15 at $0.10 a day (1.40 over 14 days)');
  assert.equal(m2.stats.find(s => s.label === 'יתרה ב-OpenAI').value, '$15.00');
  assert.equal(m2.lists[1].items.length, 2);

  const evil = await mf.dispatchFetch(BASE + '/api/admin/manifest', { headers: { ...as(admin), Origin: 'https://evil.example' } });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  assert.equal((await mf.dispatchFetch(BASE + '/api/admin/manifest', { headers: { ...as('a@example.com'), Origin: SSO } })).status, 403);
});

test('chunking cuts at quiet moments and skips silence', () => {
  const sr = SAMPLE_RATE;
  const s = new Float32Array(12 * 60 * sr);
  for (let i = 0; i < s.length; i++) s[i] = 0.3 * Math.sin(i / 5);
  s.fill(0, Math.round(292 * sr), Math.round(293 * sr)); // a pause just before the 5-minute mark
  const chunks = planChunks(s);
  assert.equal(chunks.length, 3);
  assert.ok(chunks[0].end / sr > 292 && chunks[0].end / sr < 293, 'cut inside the pause');
  assert.equal(chunks.at(-1).end, s.length);
  assert.equal(planChunks(new Float32Array(120 * sr)).length, 0, 'silence is skipped');
  assert.ok(chunks.every(c => c.seconds <= 300));
});

test('add-ons from the dashboard: summaries and files for someone whose plan does not give them', async () => {
  const summarize = (who, body) => post('/api/summarize', who, body);
  const upload = who => mf.dispatchFetch(BASE + '/api/summary/file', {
    method: 'POST', headers: { ...as(who), 'Content-Type': 'application/pdf', 'Content-Length': '1000', 'X-Filename': 'a.pdf' }, body: new Uint8Array(1000),
  });
  const T = [{ title: 'שיעור', text: 'שלום '.repeat(200) }];

  // A Basic user: no "lesson" style and no files. The dashboard gives 2 summaries and 1 file.
  const who = 'addon@example.com';
  dash[who] = { plan: 'timlul:basic', addons: { summaries: 2, summary_files: 1 } };
  assert.deepEqual((await me(who)).summary.addons, { summaries: 2, files: 1 });
  assert.equal((await upload(who)).status, 200, 'a file is allowed by the add-on');
  const usedBefore = (await me(who)).used;

  let r = await summarize(who, { style: 'lesson', texts: T, files: ['x'], pages: 5 });
  assert.equal(r.status, 400, 'not their file');
  const f = await (await upload(who)).json();
  r = await summarize(who, { style: 'lesson', texts: T, files: [f.id], pages: 31 });
  assert.equal(r.status, 403, '30 pages through an add-on');
  r = await summarize(who, { style: 'lesson', texts: T, files: [f.id], pages: 10 });
  assert.equal(r.status, 200);
  const out = await r.json();
  assert.equal(out.addon, true);
  assert.equal(out.credits, 0, 'not taken from the minutes');
  let m = await me(who);
  assert.equal(m.used, usedBefore, 'no minutes used');
  assert.deepEqual(m.summary.addons, { summaries: 1, files: 0 });

  // The file is used up. The add-on summary is used first, even for a style the plan gives.
  assert.equal((await summarize(who, { style: 'lesson', texts: T, extra: [{ name: 'n.txt', text: 'x' }] })).status, 403, 'no files left');
  r = await summarize(who, { style: 'short', texts: T });
  assert.equal((await r.json()).addon, true, 'the add-on first');
  assert.equal((await me(who)).used, usedBefore, 'still no minutes');
  assert.deepEqual((await me(who)).summary.addons, { summaries: 0, files: 0 });
  // All used: back to the plan's own rules and minutes.
  assert.equal((await summarize(who, { style: 'terms', texts: T })).status, 403);
  r = await summarize(who, { style: 'bullets', texts: T });
  assert.equal((await r.json()).addon, false);
  assert.ok((await me(who)).used > usedBefore);

  // No plan at all: summaries from the add-on instead of the trial; nothing is taken from the minutes.
  const none = 'noplan@example.com';
  dash[none] = { plan: null, bonus: 10, addons: { summaries: 1 } };
  r = await summarize(none, { style: 'questions', texts: T });
  assert.equal(r.status, 200);
  assert.equal((await me(none)).summary.trialLeft, true, 'the trial summary is untouched');
  assert.equal((await me(none)).remaining, 10);
  assert.equal((await summarize(none, { style: 'questions', texts: T })).status, 403);

  // A failed summary does not use the add-on up.
  const fail = 'addonfail@example.com';
  dash[fail] = { plan: 'timlul:basic', addons: { summaries: 1 } };
  openaiFails = true;
  assert.equal((await summarize(fail, { style: 'terms', texts: T })).status, 502);
  openaiFails = false;
  assert.deepEqual((await me(fail)).summary.addons, { summaries: 1, files: 0 });
});

test('the unlimited plan summarizes several transcripts together, with files', async () => {
  const who = 'unl-sum@example.com';
  dash[who] = { plan: 'timlul:unlimited' };
  const T = [{ title: 'a', text: 'שלום '.repeat(100) }];
  const m = await me(who);
  assert.deepEqual([m.summary.level, m.summary.texts, m.summary.files, m.summary.pages], [3, 5, 5, 100]);
  assert.equal((await post('/api/summarize', who, { style: 'terms', texts: [...T, ...T, ...T, ...T, ...T] })).status, 200);
  assert.equal((await post('/api/summarize', who, { style: 'terms', texts: [...T, ...T, ...T, ...T, ...T, ...T] })).status, 403, 'five at most');
});

const diarizeForm = async (seconds, refs = [], refSeconds = 4) => {
  const f = new FormData();
  f.set('file', new Blob([await wav(seconds)], { type: 'audio/wav' }), 'a.wav');
  for (let i = 0; i < refs.length; i++) { f.append('ref_name', refs[i]); f.append('ref', new Blob([await wav(refSeconds)], { type: 'audio/wav' }), 'r.wav'); }
  return f;
};
const diarize = async (email, form) => {
  const req = new Request(BASE + '/api/transcribe?diarize=1&lang=he', { method: 'POST', body: form });
  const body = new Uint8Array(await req.arrayBuffer());
  return mf.dispatchFetch(BASE + '/api/transcribe?diarize=1&lang=he', { method: 'POST', headers: { ...as(email), 'content-type': req.headers.get('content-type'), 'content-length': String(body.length) }, body });
};

test('by speaker: segments with speakers, charged like the accurate model, only for plans that have it', async () => {
  diarizeMode = 'ok';
  dash['d1@example.com'] = { plan: 'timlul:basic' };
  const res = await diarize('d1@example.com', await diarizeForm(60));
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data.segments.map(x => [x.speaker, x.text]), [['A', 'שלום מה נשמע'], ['B', 'טוב תודה']]);
  const c = diarizeCalls.at(-1);
  assert.equal(c.model, 'gpt-4o-transcribe-diarize');
  assert.equal(c.format, 'diarized_json');
  assert.ok(c.fields.includes('chunking_strategy'));
  assert.equal(c.language, 'he');
  assert.equal((await me('d1@example.com', true)).used, 2, 'a minute costs two, like the accurate model');
  // the free plan (no accurate model) has no speakers either
  const denied = await diarize('a@example.com', await diarizeForm(30));
  assert.equal(denied.status, 403);
  // unless the plan's JSON says so
  dash['d2@example.com'] = { plan: 'timlul:free', override: { diarize: true, minutes: 20 } };
  assert.equal((await diarize('d2@example.com', await diarizeForm(30))).status, 200);
  dash['d3@example.com'] = { plan: 'timlul:basic', override: { diarize: false } };
  assert.equal((await diarize('d3@example.com', await diarizeForm(30))).status, 403, 'a plan can switch it off');
});

test('by speaker: clips of known speakers are passed on, and dropped when OpenAI refuses them', async () => {
  dash['d4@example.com'] = { plan: 'timlul:basic' };
  diarizeMode = 'ok';
  assert.equal((await diarize('d4@example.com', await diarizeForm(30, ['spk1', 'spk2']))).status, 200);
  let c = diarizeCalls.at(-1);
  assert.deepEqual(c.names, ['spk1', 'spk2']);
  assert.match(c.refs[0], /^data:audio\/wav;base64,UklGR/);
  // a clip that is too long is ignored
  await diarize('d4@example.com', await diarizeForm(30, ['spk1'], 20));
  assert.deepEqual(diarizeCalls.at(-1).names, []);
  // refused: tried again without them
  diarizeMode = 'refuse-known';
  const n = diarizeCalls.length;
  const res = await diarize('d4@example.com', await diarizeForm(30, ['spk1']));
  assert.equal(res.status, 200);
  assert.equal(diarizeCalls.length, n + 2);
  assert.equal((await res.json()).usedKnown, false);
  diarizeMode = null;
});

test('YouTube: a link is turned into audio by the download service, with the quota checked first', async () => {
  const c = await (await mf.dispatchFetch(BASE + '/api/config')).json();
  assert.equal(c.youtube, true);
  const yt = (email, link) => mf.dispatchFetch(BASE + '/api/youtube?url=' + encodeURIComponent(link), { headers: as(email) });
  dash['y1@example.com'] = { plan: 'timlul:basic' };
  let res = await yt('y1@example.com', 'https://youtu.be/dQw4w9WgXcQ?t=5');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-duration'), '95');
  assert.equal(decodeURIComponent(res.headers.get('x-title')), 'שיעור ביוטיוב');
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [1, 2, 3, 4, 5]);
  const call = ytCalls.at(-1);
  assert.equal(call.auth, 'Bearer yt-secret');
  assert.equal(new URL(call.url).searchParams.get('v'), 'dQw4w9WgXcQ');
  assert.equal(new URL(call.url).searchParams.get('max'), String(180 * 60), 'the longest video the user could still transcribe');
  for (const link of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=x', 'https://m.youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com/live/dQw4w9WgXcQ']) {
    assert.equal((await yt('y1@example.com', link)).status, 200, link);
  }
  for (const bad of ['https://evil.com/watch?v=dQw4w9WgXcQ', 'https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ', 'not a link', 'https://www.youtube.com/watch?v=short', 'file:///etc/passwd']) {
    assert.equal((await yt('y1@example.com', bad)).status, 400, bad);
  }
  const n = ytCalls.length;
  const long = await yt('y1@example.com', 'https://youtu.be/LONGLONGLON');
  assert.equal(long.status, 422);
  assert.match((await long.json()).message, /ארוך/);
  assert.equal(ytCalls.length, n + 1);
  // no minutes, nothing is fetched
  dash['y2@example.com'] = { plan: null };
  const none = await yt('y2@example.com', 'https://youtu.be/dQw4w9WgXcQ');
  assert.equal(none.status, 402);
  assert.equal(ytCalls.length, n + 1);
  assert.equal((await mf.dispatchFetch(BASE + '/api/youtube?url=x')).status, 401);
});

test('Google Drive: a folder link lists its audio files (also in sub-folders), a file link gives its bytes, quota and links are checked', async () => {
  dash['dr1@example.com'] = { plan: 'timlul:basic' };
  const list = (email, link) => mf.dispatchFetch(BASE + '/api/drive/list?url=' + encodeURIComponent(link), { headers: as(email) });
  let res = await list('dr1@example.com', 'https://drive.google.com/drive/folders/FOLDERaaaaaaaa1?usp=sharing');
  assert.equal(res.status, 200);
  let d = await res.json();
  assert.equal(d.kind, 'folder');
  assert.equal(d.title, 'שיעורים');
  assert.deepEqual(d.files.map(f => [f.id, f.name, f.path]), [
    ['FILEaaaaaaaaa1', 'שיעור 1.mp3', ''], ['FILEaaaaaaaaa2', 'שיעור & 2.m4a', ''], ['FILEaaaaaaaaa4', 'שיעור 3.wav', 'חלק ב']], 'the pdf is left out, sub-folders are read');

  res = await list('dr1@example.com', 'https://drive.google.com/file/d/FILEaaaaaaaaa1/view?usp=sharing');
  d = await res.json();
  assert.deepEqual([d.kind, d.files.length, d.files[0].name], ['file', 1, 'שיעור 1.mp3']);
  assert.equal((await list('dr1@example.com', 'https://drive.google.com/open?id=FILEprivateaaa')).status, 422, 'not shared');
  assert.equal((await list('dr1@example.com', 'https://drive.google.com/drive/folders/NOTAFOLDER12345')).status, 422);
  for (const bad of ['https://evil.com/drive/folders/FOLDERaaaaaaaa1', 'https://drive.google.com.evil.com/file/d/FILEaaaaaaaaa1', 'nope', 'http://drive.google.com/file/d/FILEaaaaaaaaa1']) {
    assert.equal((await list('dr1@example.com', bad)).status, 400, bad);
  }

  const get = (email, id) => mf.dispatchFetch(BASE + '/api/drive/file?id=' + id, { headers: as(email) });
  res = await get('dr1@example.com', 'FILEaaaaaaaaa2');
  assert.equal(res.status, 200);
  assert.equal(decodeURIComponent(res.headers.get('x-title')), 'שיעור 2.mp3');
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [9, 8, 7]);
  assert.equal((await get('dr1@example.com', 'FILEprivateaaa')).status, 422);
  assert.equal((await get('dr1@example.com', '../x')).status, 400);
  dash['dr2@example.com'] = { plan: null };
  const n = driveCalls.length;
  assert.equal((await get('dr2@example.com', 'FILEaaaaaaaaa1')).status, 402);
  assert.equal(driveCalls.length, n, 'no minutes: nothing fetched');
  assert.equal((await mf.dispatchFetch(BASE + '/api/drive/list?url=x')).status, 401);
});

test('translation: parts come back in order, paid by what it cost, refused when there is nothing to pay with', async () => {
  const tr = (email, body) => post('/api/translate', email, body);
  dash['t1@example.com'] = { plan: 'timlul:basic' };
  const before = (await me('t1@example.com')).used;
  let res = await tr('t1@example.com', { to: 'en', items: ['שלום', '', 'מה נשמע'] });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data.items, ['EN:שלום', '', 'EN:מה נשמע']);
  assert.ok(data.credits >= 1);
  const c = translateCalls.at(-1);
  assert.match(c.instructions, /into English/);
  assert.equal(c.text.format.type, 'json_schema');
  assert.equal(c.store, false);
  assert.equal(Math.round(((await me('t1@example.com', true)).used - before) * 100) / 100, data.credits, 'the quota is charged the real cost');
  // bad requests
  assert.equal((await tr('t1@example.com', { to: 'xx', items: ['a'] })).status, 400);
  assert.equal((await tr('t1@example.com', { to: 'en', items: [' ', ''] })).status, 400);
  assert.equal((await tr('t1@example.com', { to: 'en', items: ['א'.repeat(13000)] })).status, 413);
  assert.equal((await mf.dispatchFetch(BASE + '/api/translate', { method: 'POST', body: '{}' })).status, 401);
  // OpenAI returns a different number of parts: tried again once, then nothing is charged
  translateMode = 'short';
  const n = translateCalls.length;
  const used = (await me('t1@example.com', true)).used;
  res = await tr('t1@example.com', { to: 'en', items: ['א', 'ב'] });
  assert.equal(res.status, 502);
  assert.equal(translateCalls.length, n + 2);
  assert.equal((await me('t1@example.com', true)).used, used, 'a failed translation is free');
  translateMode = 'fail';
  assert.equal((await tr('t1@example.com', { to: 'en', items: ['א'] })).status, 502);
  translateMode = null;
  // no minutes at all
  dash['t2@example.com'] = { plan: null };
  assert.equal((await tr('t2@example.com', { to: 'en', items: ['א'] })).status, 402);
  // a plan can switch it off
  dash['t3@example.com'] = { plan: 'timlul:basic', override: { translate: false } };
  assert.equal((await tr('t3@example.com', { to: 'en', items: ['א'] })).status, 403);
  assert.equal((await me('t3@example.com')).features.translate, false);
  const cfg = await (await mf.dispatchFetch(BASE + '/api/config')).json();
  assert.equal(cfg.translateLanguages.en, 'אנגלית');
});

test('library: transcripts and folders are kept in the account, private, and can be moved, renamed and deleted', async () => {
  const L = (email, path, method = 'GET', body) => mf.dispatchFetch(BASE + '/api/library' + path, {
    method, headers: { ...as(email), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = async r => ({ status: r.status, ...(await r.json()) });
  const a = 'lib1@example.com', b = 'lib2@example.com';
  assert.equal((await mf.dispatchFetch(BASE + '/api/library')).status, 401);
  assert.deepEqual((await j(await L(a, ''))).items, []);

  const f1 = (await j(await L(a, '/folders', 'POST', { name: '  שיעורים  ' }))).folder;
  assert.equal(f1.name, 'שיעורים');
  const f2 = (await j(await L(a, '/folders', 'POST', { name: 'חורף', parent: f1.id }))).folder;
  assert.equal(f2.parent, f1.id);
  assert.equal((await L(a, '/folders', 'POST', { name: '   ' })).status, 400);

  const it = (await j(await L(a, '/items', 'POST', { name: 'שיעור 1', text: 'שלום עולם', seconds: 61, folder: f2.id }))).item;
  assert.equal(it.folder, f2.id);
  assert.equal(it.chars, 9);
  assert.equal((await L(a, '/items', 'POST', { name: 'x', text: '   ' })).status, 400);
  assert.equal((await L(a, '/items', 'POST', { name: 'x', text: 'y', folder: 'nope-nope-nope' })).status, 404);

  let lib = await j(await L(a, ''));
  assert.deepEqual([lib.folders.length, lib.items.length], [2, 1]);
  assert.equal(lib.items[0].text, undefined, 'the list has no text');
  assert.equal((await j(await L(a, '/items/' + it.id))).item.text, 'שלום עולם');

  // private to the account
  assert.equal((await L(b, '/items/' + it.id)).status, 404);
  assert.equal((await L(b, '/items/' + it.id, 'PUT', { name: 'hack' })).status, 404);
  assert.equal((await L(b, '/folders/' + f1.id, 'DELETE')).status, 404);
  assert.deepEqual((await j(await L(b, ''))).folders, []);
  assert.equal((await L(b, '/items', 'POST', { name: 'x', text: 'y', folder: f1.id })).status, 404, 'not into someone else’s folder');

  // edit the text, rename, move
  const edited = (await j(await L(a, '/items/' + it.id, 'PUT', { text: 'שלום עולם מתוקן', name: 'שם חדש', folder: null }))).item;
  assert.deepEqual([edited.name, edited.folder, edited.chars], ['שם חדש', null, 15]);
  assert.equal((await j(await L(a, '/items/' + it.id))).item.text, 'שלום עולם מתוקן');
  await L(a, '/items/' + it.id, 'PUT', { folder: f2.id });

  // folders: rename, move, never into themselves
  assert.equal((await j(await L(a, '/folders/' + f1.id, 'PUT', { name: 'קורסים' }))).folder.name, 'קורסים');
  assert.equal((await L(a, '/folders/' + f1.id, 'PUT', { parent: f2.id })).status, 400, 'into its own child');
  assert.equal((await L(a, '/folders/' + f1.id, 'PUT', { parent: f1.id })).status, 400);
  assert.equal((await j(await L(a, '/folders/' + f2.id, 'PUT', { parent: null }))).folder.parent, null);

  // several at once (what was kept in the browser comes over)
  const many = await j(await L(a, '/items', 'POST', { items: [{ name: 'א', text: 'אאא' }, { name: 'ב', text: 'בבב', folder: f1.id }] }));
  assert.equal(many.items.length, 2);

  // deleting a folder takes what is in it
  const del = await j(await L(a, '/folders/' + f2.id, 'DELETE'));
  assert.deepEqual([del.folders, del.items], [1, 1]);
  assert.equal((await L(a, '/items/' + it.id)).status, 404);
  lib = await j(await L(a, ''));
  assert.deepEqual([lib.folders.length, lib.items.length], [1, 2]);
  assert.equal((await j(await L(a, '/items/' + many.items[0].id, 'DELETE'))).ok, true);
  assert.equal((await j(await L(a, '/items/' + many.items[0].id, 'DELETE'))).ok, false);
});

test('library: a folder can be shared with another user (read-only, live) and sent to my own email', async () => {
  const L = (email, path, method = 'GET', body) => mf.dispatchFetch(BASE + '/api/library' + path, {
    method, headers: { ...as(email), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = async r => ({ status: r.status, ...(await r.json()) });
  const a = 'own@example.com', b = 'guest@example.com', c = 'other@example.com';
  const f = (await j(await L(a, '/folders', 'POST', { name: 'קורס' }))).folder;
  const sub = (await j(await L(a, '/folders', 'POST', { name: 'חלק ב', parent: f.id }))).folder;
  const i1 = (await j(await L(a, '/items', 'POST', { name: 'שיעור 1', text: 'טקסט סודי', folder: f.id }))).item;
  const priv = (await j(await L(a, '/items', 'POST', { name: 'פרטי', text: 'לא משותף' }))).item;

  assert.equal((await L(a, '/folders/' + f.id + '/share', 'POST', { email: 'not-an-email' })).status, 400);
  assert.equal((await L(a, '/folders/' + f.id + '/share', 'POST', { email: a })).status, 400, 'not with yourself');
  assert.equal((await L(c, '/folders/' + f.id + '/share', 'POST', { email: b })).status, 404, 'only the owner shares');
  assert.equal((await L(a, '/folders/' + f.id + '/share', 'POST', { email: ' Guest@Example.com ' })).status, 200);
  assert.deepEqual((await j(await L(a, ''))).shares, [{ folder: f.id, email: b }]);

  // the guest sees the folder, what is under it, and can read the transcripts, but nothing else
  let sh = await j(await L(b, '/shared'));
  assert.deepEqual(sh.roots.map(r => [r.id, r.name, r.owner]), [[f.id, 'קורס', a]]);
  assert.deepEqual(sh.folders.map(x => x.id), [sub.id]);
  assert.deepEqual(sh.items.map(x => x.id), [i1.id]);
  assert.equal((await j(await L(b, '/shared/items/' + i1.id))).item.text, 'טקסט סודי');
  assert.equal((await L(b, '/shared/items/' + priv.id)).status, 404, 'an item outside the folder');
  assert.equal((await L(c, '/shared/items/' + i1.id)).status, 404, 'someone it was not shared with');
  assert.equal((await L(b, '/items/' + i1.id, 'PUT', { name: 'x' })).status, 404, 'read-only');
  assert.equal((await L(b, '/folders/' + f.id, 'DELETE')).status, 404);
  assert.deepEqual((await j(await L(c, '/shared'))).roots, []);

  // live: what the owner adds later is there too
  const later = (await j(await L(a, '/items', 'POST', { name: 'שיעור 2', text: 'חדש', folder: sub.id }))).item;
  sh = await j(await L(b, '/shared'));
  assert.deepEqual(sh.items.map(x => x.id).sort(), [i1.id, later.id].sort());
  assert.equal((await j(await L(b, '/shared/items/' + later.id))).item.text, 'חדש');

  // the guest leaves, or the owner stops sharing
  assert.equal((await L(c, '/folders/' + f.id + '/share/' + b, 'DELETE')).status, 404);
  assert.equal((await L(b, '/folders/' + f.id + '/share/' + encodeURIComponent(b), 'DELETE')).status, 200);
  assert.deepEqual((await j(await L(b, '/shared'))).roots, []);
  await L(a, '/folders/' + f.id + '/share', 'POST', { email: b });
  assert.equal((await L(a, '/folders/' + f.id + '/share/' + encodeURIComponent(b), 'DELETE')).status, 200);
  assert.equal((await L(b, '/shared/items/' + i1.id)).status, 404);
  // deleting the folder ends its shares
  await L(a, '/folders/' + f.id + '/share', 'POST', { email: b });
  await L(a, '/folders/' + f.id, 'DELETE');
  assert.deepEqual((await j(await L(b, '/shared'))).roots, []);

  // to my own email: paid plans, as the user, the zip as an attachment
  const send = email => post('/api/email/folder', email, { name: 'קורס', zip: Buffer.from('PK-zip').toString('base64'), count: 2 });
  assert.equal((await send('nofree@example.com')).status, 403);
  dash['mailer@example.com'] = { plan: 'timlul:basic' };
  assert.equal((await send('mailer@example.com')).status, 200);
  const call = calls.findLast(x => x.url.includes('/api/email/me'));
  assert.equal(call.auth, 'Bearer tok-mailer@example.com');
  assert.match(call.json.attachments[0].filename, /^קורס\.zip$/);
  assert.equal(Buffer.from(call.json.attachments[0].content, 'base64').toString(), 'PK-zip');
  assert.equal((await post('/api/email/folder', 'mailer@example.com', { name: 'x', zip: '' })).status, 400);
});
