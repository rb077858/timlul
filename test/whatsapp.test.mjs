// WhatsApp voice messages (src/whatsapp.js): who sees it, the site ↔ bridge calls, and the quota.
// The bridge, reem.bi and OpenAI are mocked. `npm test` builds first.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';

const TOKEN = 'bridge-secret-0123456789abcdefghij';
const plans = { 'tester@example.com': 'timlul:basic', 'paying@example.com': 'timlul:basic', 'poor@example.com': 'timlul:tiny' };
const FEATURES = { 'timlul:basic': { minutes: 180, strong: true }, 'timlul:tiny': { minutes: 1, strong: false } };
const bridgeCalls = [];
const openaiForms = [];
let bridgeUp = true;

async function mock(req) {
  const url = new URL(req.url);
  if (url.host === 'login.reembir.com' && url.pathname === '/api/userinfo') {
    const email = (req.headers.get('authorization') || '').replace('Bearer tok-', '');
    const plan = plans[email];
    return Response.json({ user: { id: 'u', email, name: 'T' }, access: { plan: plan ? { id: plan, name: plan } : null, features: plan ? FEATURES[plan] : {} } });
  }
  if (url.host === 'bridge.example.com') {
    if (!bridgeUp) throw new Error('connection refused');
    if (req.headers.get('authorization') !== 'Bearer ' + TOKEN) return Response.json({ error: 'unauthorized' }, { status: 401 });
    const body = req.method === 'POST' ? await req.json().catch(() => null) : null;
    bridgeCalls.push({ path: url.pathname, method: req.method, body });
    if (url.pathname.endsWith('/link')) return Response.json(body.method === 'code' ? { state: 'code', code: 'ABCD-1234' } : { state: 'qr', qr: 'data:image/png;base64,AA' });
    if (url.pathname.endsWith('/chats')) return Response.json({ groups: [{ id: '1@g.us', name: 'משפחה', size: 5 }], chats: [] });
    if (url.pathname.endsWith('/settings') || url.pathname.endsWith('/logout')) return Response.json({ ok: true, state: 'idle' });
    return Response.json({ state: 'open', phone: '972500000000', name: 'Me' });
  }
  if (url.host === 'api.openai.com' && url.pathname === '/v1/audio/transcriptions') {
    const form = await req.formData();
    openaiForms.push({ model: form.get('model'), language: form.get('language'), type: form.get('file').type, size: form.get('file').size });
    return Response.json({ text: 'שלום, מה שלומך?' });
  }
  return new Response('unexpected ' + req.url, { status: 599 });
}

let mf;
before(async () => {
  mf = new Miniflare({
    modules: true,
    scriptPath: 'dist/index.js',
    compatibilityDate: '2025-09-01',
    durableObjects: { STORE: { className: 'Store', useSQLite: true } },
    bindings: { OPENAI_API_KEY: 'sk-test', WA_ALLOWED_EMAILS: 'Tester@example.com, poor@example.com', WA_BRIDGE_TOKEN: TOKEN },
    serviceBindings: { ASSETS: () => new Response('asset') },
    outboundService: mock,
  });
});
after(() => mf?.dispose());

const BASE = 'http://localhost';
const req = (path, email, init = {}) => mf.dispatchFetch(BASE + path, { ...init, headers: { Authorization: 'Bearer tok-' + email, 'Content-Type': 'application/json', ...(init.headers || {}) } });
const bridge = (path, init = {}) => mf.dispatchFetch(BASE + path, { ...init, headers: { Authorization: 'Bearer ' + TOKEN, ...(init.headers || {}) } });
const voice = (sid, seconds, q = {}) => bridge('/api/wa/bridge/transcribe?' + new URLSearchParams({ sid, seconds: String(seconds), chat: 'דנה', sender: 'דנה', ...q }), {
  method: 'POST', body: new Uint8Array(4000), headers: { 'Content-Type': 'audio/ogg; codecs=opus' },
});

test('hidden from everyone not on the list: no menu flag, every /api/wa route is 404', async () => {
  const me = await (await req('/api/me', 'paying@example.com')).json();
  assert.equal(me.whatsapp, undefined);
  assert.equal((await req('/api/wa', 'paying@example.com')).status, 404);
  assert.equal((await req('/api/wa/link', 'paying@example.com', { method: 'POST', body: '{}' })).status, 404);
  const tester = await (await req('/api/me', 'tester@example.com')).json();
  assert.equal(tester.whatsapp, true);
});

test('the bridge must sign its calls; without a hello the service is offline', async () => {
  assert.equal((await mf.dispatchFetch(BASE + '/api/wa/bridge/hello', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await bridge('/api/wa/bridge/hello', { method: 'POST', headers: { Authorization: 'Bearer wrong' }, body: '{}' })).status, 401);
  const state = await (await req('/api/wa', 'tester@example.com')).json();
  assert.equal(state.online, false);
  assert.equal(state.settings.private.mode, 'all');
  assert.equal((await req('/api/wa/link', 'tester@example.com', { method: 'POST', body: JSON.stringify({ method: 'qr' }) })).status, 503);
  // Only https addresses (or localhost for development) are accepted.
  assert.equal((await bridge('/api/wa/bridge/hello', { method: 'POST', body: JSON.stringify({ url: 'http://evil.example.com' }) })).status, 400);
});

let sid;
test('after the bridge says hello: linking by QR and by code goes through it, with the sid and not the email', async () => {
  assert.equal((await bridge('/api/wa/bridge/hello', { method: 'POST', body: JSON.stringify({ url: 'https://bridge.example.com/', version: '1' }) })).status, 200);
  const state = await (await req('/api/wa', 'tester@example.com')).json();
  assert.equal(state.online, true);
  assert.equal(state.session.state, 'open');
  const qr = await (await req('/api/wa/link', 'tester@example.com', { method: 'POST', body: JSON.stringify({ method: 'qr' }) })).json();
  assert.equal(qr.state, 'qr');
  const bad = await req('/api/wa/link', 'tester@example.com', { method: 'POST', body: JSON.stringify({ method: 'code', phone: '12' }) });
  assert.equal(bad.status, 400);
  const code = await (await req('/api/wa/link', 'tester@example.com', { method: 'POST', body: JSON.stringify({ method: 'code', phone: '+972 50-123-4567' }) })).json();
  assert.equal(code.code, 'ABCD-1234');
  const link = bridgeCalls.filter(c => c.path.endsWith('/link')).pop();
  assert.equal(link.body.phone, '972501234567');
  sid = link.path.split('/')[2];
  assert.match(sid, /^[0-9a-f]{24}$/);
  assert.ok(!JSON.stringify(bridgeCalls).includes('tester@'));
});

test('settings are cleaned, saved, pushed to the bridge and read back by it', async () => {
  const r = await (await req('/api/wa/settings', 'tester@example.com', { method: 'PUT', body: JSON.stringify({
    enabled: true, model: 'strong', language: 'he', maxMinutes: 99, own: 'yes',
    private: { mode: 'only', deliver: 'chat', list: [{ id: '972501111111@s.whatsapp.net', name: 'דנה' }, { id: 'bad id!' }] },
    groups: { mode: 'weird', deliver: 'tamlulim' },
  }) })).json();
  assert.equal(r.settings.model, 'strong');
  assert.equal(r.settings.maxMinutes, 30);
  assert.equal(r.settings.own, false);
  assert.equal(r.settings.private.list.length, 1);
  assert.equal(r.settings.groups.mode, 'off');
  assert.ok(bridgeCalls.some(c => c.path === `/sessions/${sid}/settings`));
  const seen = await (await bridge('/api/wa/bridge/settings?sid=' + sid)).json();
  assert.equal(seen.allowed, true);
  assert.equal(seen.settings.private.deliver, 'chat');
  assert.equal((await bridge('/api/wa/bridge/settings?sid=ffffffffffffffffffffffff')).status, 404);
});

test('a voice message is transcribed by OpenAI with the chosen model and language, and paid from the monthly minutes', async () => {
  const before = await (await req('/api/me', 'tester@example.com')).json();
  const r = await voice(sid, 90);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.text, 'שלום, מה שלומך?');
  assert.equal(d.model, 'strong');
  assert.equal(d.credits, 3); // 1.5 minutes × 2 (accurate model)
  const sent = openaiForms.pop();
  assert.equal(sent.model, 'gpt-4o-transcribe');
  assert.equal(sent.language, 'he');
  assert.equal(sent.type, 'audio/ogg');
  const after = await (await req('/api/me', 'tester@example.com')).json();
  assert.equal(Math.round((after.used - before.used) * 100) / 100, 3);
  const state = await (await req('/api/wa', 'tester@example.com')).json();
  assert.equal(state.month.count, 1);
  assert.equal(state.history[0].text, 'שלום, מה שלומך?');
  assert.equal(state.history[0].chat, 'דנה');
});

test('too long for the user\'s limit: refused before anything is spent', async () => {
  const r = await voice(sid, 31 * 60);
  assert.equal(r.status, 413);
  assert.equal((await r.json()).error, 'too_long');
});

test('no minutes left: 402, nothing sent to OpenAI; the accurate model is not given to a plan without it', async () => {
  await req('/api/me', 'poor@example.com');
  const s = await (await req('/api/wa/settings', 'poor@example.com', { method: 'PUT', body: JSON.stringify({ model: 'strong' }) })).json();
  assert.equal(s.settings.model, 'fast');
  await req('/api/wa/link', 'poor@example.com', { method: 'POST', body: JSON.stringify({ method: 'qr' }) });
  const poorSid = bridgeCalls.filter(c => c.path.endsWith('/link')).pop().path.split('/')[2];
  const n = openaiForms.length;
  assert.equal((await voice(poorSid, 50)).status, 200); // 50 s of the 1 minute
  const r = await voice(poorSid, 30);
  assert.equal(r.status, 402);
  assert.equal((await r.json()).error, 'quota');
  assert.equal(openaiForms.length, n + 1);
});

test('the linked phone is remembered for when the bridge is off; unlinking forgets it', async () => {
  await bridge('/api/wa/bridge/linked?sid=' + sid, { method: 'POST', body: JSON.stringify({ phone: '972500000000', name: 'Me' }) });
  bridgeUp = false;
  const off = await (await req('/api/wa', 'tester@example.com')).json();
  assert.equal(off.online, false);
  assert.equal(off.saved.phone, '972500000000');
  bridgeUp = true;
  assert.equal((await req('/api/wa/logout', 'tester@example.com', { method: 'POST', body: '{}' })).status, 200);
  const on = await (await req('/api/wa', 'tester@example.com')).json();
  assert.equal(on.saved.phone, null);
});
