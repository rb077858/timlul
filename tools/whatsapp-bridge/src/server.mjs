#!/usr/bin/env node
// The WhatsApp bridge of תמלולי: keeps users' WhatsApp linked (as a device) and sends their voice messages to the
// site to be transcribed. See README.md. Settings come from the environment (or a .env file, see .env.example).
import http from 'node:http';
import fs from 'node:fs/promises';
import { readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { Session } from './session.mjs';
import { makeWorker } from './worker.mjs';

const VERSION = '1.0.0';
const here = path.dirname(fileURLToPath(import.meta.url));
try { process.loadEnvFile(path.join(here, '..', '.env')); } catch {} // a .env file next to package.json, if there is one
const env = process.env;
const PORT = Number(env.PORT || 8790);
const TOKEN = env.WA_BRIDGE_TOKEN || '';
const SITE_URL = env.SITE_URL || '';
const DATA_DIR = path.resolve(env.DATA_DIR || path.join(here, '..', 'data'));
const logger = pino({ level: env.LOG_LEVEL || 'info' });

if (TOKEN.length < 24 || !SITE_URL) {
  console.error('Missing settings: WA_BRIDGE_TOKEN (at least 24 characters, the same as in Cloudflare) and SITE_URL (the site\'s address).');
  console.error('Copy .env.example to .env and fill it in.');
  process.exit(1);
}

const worker = makeWorker({ siteUrl: SITE_URL, token: TOKEN, log: logger });
const logo = await fs.readFile(path.join(here, '..', 'assets', 'tamlulim.jpg')).catch(() => null);
const sessions = new Map();

function session(sid) {
  if (!/^[0-9a-f]{24}$/.test(sid)) return null;
  let s = sessions.get(sid);
  if (!s) {
    s = new Session({ sid, dir: path.join(DATA_DIR, 'sessions', sid), worker, logger, logo });
    sessions.set(sid, s);
  }
  return s;
}

// Linked accounts come back on every start.
async function restore() {
  await fs.mkdir(path.join(DATA_DIR, 'sessions'), { recursive: true });
  for (const sid of await fs.readdir(path.join(DATA_DIR, 'sessions'))) {
    const s = session(sid);
    if (!s) continue;
    await s.load();
    if (await s.isRegistered()) s.connect().catch(e => logger.error({ sid, err: e.message }, 'reconnect failed'));
  }
}

// ---------- the HTTP API (only the site calls it) ----------

function authorized(req) {
  const got = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer /, ''));
  const want = Buffer.from(TOKEN);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > 1e6) throw new Error('too large'); }
  try { return JSON.parse(body || '{}'); } catch { return {}; }
}

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://bridge');
    if (url.pathname === '/health') return send(res, 200, { ok: true, version: VERSION });
    if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
    const m = url.pathname.match(/^\/sessions\/([0-9a-f]{24})(?:\/(link|cancel|logout|chats|settings))?$/);
    const s = m && session(m[1]);
    if (!s) return send(res, 404, { error: 'not_found' });
    const action = m[2] || '';
    if (!action && req.method === 'GET') return send(res, 200, s.view());
    if (action === 'link' && req.method === 'POST') {
      const body = await readJson(req);
      const phone = String(body.phone || '').replace(/\D+/g, '');
      if (body.method === 'code' && !/^[1-9]\d{7,14}$/.test(phone)) return send(res, 400, { error: 'bad_phone', message: 'מספר טלפון לא תקין' });
      return send(res, 200, await s.link(body.method === 'code' ? 'code' : 'qr', phone));
    }
    if (action === 'cancel' && req.method === 'POST') return send(res, 200, await s.cancel());
    if (action === 'logout' && req.method === 'POST') return send(res, 200, await s.logout());
    if (action === 'chats' && req.method === 'GET') {
      try { return send(res, 200, await s.chats()); } catch (e) { return send(res, 409, { error: e.code || 'chats', message: e.message }); }
    }
    if (action === 'settings' && req.method === 'POST') {
      const body = await readJson(req);
      if (body.settings) s.settings = body.settings;
      await s.refreshSettings(); // the site's own copy is the one that counts
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'not_found' });
  } catch (e) {
    logger.error(e);
    send(res, 500, { error: 'bridge', message: 'שגיאה בשירות הוואטסאפ' });
  }
});

// ---------- a public address, and telling the site where it is ----------

// BRIDGE_PUBLIC_URL: a fixed address (a server, or a named Cloudflare tunnel). Otherwise, with TUNNEL=cloudflared
// (the default), a free Cloudflare quick tunnel is opened (cloudflared must be installed) and its random address
// is sent to the site every minute. SITE_URL on localhost (wrangler dev) needs no tunnel at all.
async function publicUrl() {
  if (env.BRIDGE_PUBLIC_URL) return env.BRIDGE_PUBLIC_URL.replace(/\/+$/, '');
  if (/^http:\/\/(localhost|127\.0\.0\.1)/.test(SITE_URL) || env.TUNNEL === 'none') return `http://localhost:${PORT}`;
  return new Promise((resolve, reject) => {
    const bin = env.CLOUDFLARED_BIN || 'cloudflared';
    const p = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => reject(new Error('cloudflared gave no address in 45 seconds')), 45000);
    const look = chunk => {
      const hit = String(chunk).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (hit) { clearTimeout(timer); resolve(hit[0]); }
    };
    p.stdout.on('data', look);
    p.stderr.on('data', look);
    p.on('error', e => { clearTimeout(timer); reject(new Error(`${bin} could not start (${e.code}). Install cloudflared, or set BRIDGE_PUBLIC_URL`)); });
    p.on('exit', code => { logger.error({ code }, 'cloudflared stopped; exiting so that it can be started again'); process.exit(1); });
    process.on('exit', () => p.kill());
  });
}

async function sayHello(url) {
  try {
    await worker.hello(url, VERSION);
    if (!sayHello.ok) logger.info({ url, site: SITE_URL }, 'the site knows where the bridge is');
    sayHello.ok = true;
  } catch (e) {
    sayHello.ok = false;
    logger.warn({ err: e.message }, 'the site did not answer (is WA_BRIDGE_TOKEN the same on both sides?)');
  }
}

// One copy at a time: two would connect with the same keys, push each other off, and WhatsApp may unlink the device.
async function lock() {
  const file = path.join(DATA_DIR, 'bridge.pid');
  await fs.mkdir(DATA_DIR, { recursive: true });
  const other = Number(await fs.readFile(file, 'utf8').catch(() => 0));
  if (other && other !== process.pid) {
    let alive = false;
    try { process.kill(other, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    if (alive) {
      console.error(`The bridge is already running (process ${other}). Close the other window first (if no other window is open, delete data/bridge.pid).`);
      process.exit(1);
    }
  }
  await fs.writeFile(file, String(process.pid));
  process.on('exit', () => { try { if (Number(readFileSync(file, 'utf8')) === process.pid) unlinkSync(file); } catch {} });
}

await lock();
// Linked accounts reconnect first, before anything else, so the site never sees them as "not linked".
await restore();

server.listen(PORT, async () => {
  logger.info({ port: PORT, data: DATA_DIR }, 'whatsapp bridge started');
  let url;
  try { url = await publicUrl(); } catch (e) { logger.error(e.message); process.exit(1); }
  await sayHello(url);
  setInterval(() => sayHello(url), 60000);
  // Settings changed on the site reach a running bridge within a few minutes even if the push was missed.
  setInterval(() => { for (const s of sessions.values()) if (s.state === 'open') s.refreshSettings(); }, 5 * 60000);
});

// Stopping (Ctrl+C) disconnects without unlinking, and lets the last key updates reach the disk.
let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(sig, async () => {
  if (stopping) return;
  stopping = true;
  logger.info('stopping (the WhatsApp link stays; the next start reconnects)');
  await Promise.all([...sessions.values()].map(s => s.shutdown().catch(() => {})));
  setTimeout(() => process.exit(0), 1500);
});
