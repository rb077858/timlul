// One user's WhatsApp, linked as a device (like WhatsApp Web), through Baileys.
//
// Everything about the account stays in its folder (DATA_DIR/sessions/<sid>): the keys of the linked device
// (auth/), and meta.json with the id of its "תמלולים" group and the names of its chats (for choosing in the
// dashboard). The audio of voice messages is never written to disk; it goes to the site and is forgotten.
import fs from 'node:fs/promises';
import path from 'node:path';
import QRCode from 'qrcode';
import makeWASocket, {
  useMultiFileAuthState, DisconnectReason, Browsers, downloadMediaMessage, normalizeMessageContent,
  jidNormalizedUser, isLidUser, jidDecode, generateMessageIDV2, encodeSignedDeviceIdentity,
} from 'baileys';
import { decide, voiceOf, isGroupJid, bareJid, inChatText, digestText, formatCode } from './rules.mjs';

const GROUP_NAME = 'תמלולים';
const GROUP_ABOUT = 'כאן מגיעים התמלולים של הודעות קוליות מוואטסאפ, מאתר תמלולי. רק אתם בקבוצה. את ההגדרות משנים באתר.';
const NOTICE_EVERY = 6 * 3600_000;
const MAX_CHATS = 400;

export class Session {
  constructor({ sid, dir, worker, logger, logo }) {
    Object.assign(this, { sid, dir, worker, logger, logo });
    this.sock = null;
    this.state = 'idle';     // idle | connecting | qr | code | open | logged_out | expired | error
    this.qr = null;          // a data: URL of the current QR picture
    this.code = null;        // the 8-character pairing code
    this.error = null;
    this.settings = null;
    this.allowed = false;
    this.meta = { tamlulim: null, chats: {}, notices: {} };
    this.queue = Promise.resolve();
    this.retries = 0;
    this.stopped = false;
  }

  get authDir() { return path.join(this.dir, 'auth'); }
  get metaFile() { return path.join(this.dir, 'meta.json'); }

  /** What the dashboard shows. */
  view() {
    const me = this.sock?.user;
    const state = this.state === 'idle' && this.registered ? 'connecting' : this.state;
    return {
      state,
      qr: state === 'qr' ? this.qr : null,
      code: state === 'code' ? this.code : null,
      method: state === 'starting' ? this.method : null,
      error: this.error,
      phone: me ? jidDecode(me.id)?.user || null : null,
      name: me?.name || me?.notify || null,
      tamlulim: !!this.meta.tamlulim,
    };
  }

  async load() {
    try { this.meta = { ...this.meta, ...JSON.parse(await fs.readFile(this.metaFile, 'utf8')) }; } catch {}
  }
  saveMeta() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => fs.writeFile(this.metaFile, JSON.stringify(this.meta)).catch(() => {}), 1500);
  }
  async isRegistered() {
    try { this.registered = !!JSON.parse(await fs.readFile(path.join(this.authDir, 'creds.json'), 'utf8')).registered; } catch { this.registered = false; }
    return this.registered;
  }

  async refreshSettings() {
    try {
      const r = await this.worker.settings(this.sid);
      const before = JSON.stringify([this.allowed, this.settings]);
      this.settings = r.settings;
      this.allowed = !!r.allowed;
      if (JSON.stringify([this.allowed, this.settings]) !== before) {
        const st = r.settings || {};
        this.logger.info({ sid: this.sid, allowed: this.allowed, enabled: st.enabled, private: st.private?.mode + ' → ' + st.private?.deliver, groups: st.groups?.mode + ' → ' + st.groups?.deliver }, 'settings from the site');
      }
    } catch (e) {
      this.logger.warn({ sid: this.sid, err: e.message }, 'settings not loaded');
    }
  }

  // ---------- linking ----------

  /** Starts linking anew. method: 'qr' | 'code'. Resolves when there is something to show (a QR or a code). */
  async link(method, phone) {
    if (this.state === 'open') return this.view();
    // Already linked (just not connected yet, e.g. right after a restart): connect with the saved keys. Throwing them
    // away here would unlink the device from the phone.
    if (this.state !== 'logged_out' && (await this.isRegistered())) {
      if (!this.sock) await this.connect();
      return this.view();
    }
    await this.close();
    await fs.rm(this.authDir, { recursive: true, force: true });
    this.registered = false;
    this.stopped = false;
    this.error = null;
    this.retries = 0;
    this.pairing = method === 'code' ? { phone, requested: false } : null;
    this.method = method;
    // Answer at once with "starting": the QR or the code arrives a few seconds later, and the page asks again until
    // it's there. (Holding the request open until then took longer than the site waits.)
    this.state = 'starting';
    const attempt = this.attempt = (this.attempt || 0) + 1;
    this.connect().catch(e => { this.state = 'error'; this.error = 'החיבור לוואטסאפ נכשל. נסו שוב'; this.logger.error(e); });
    setTimeout(() => {
      if (this.attempt === attempt && this.state === 'starting') { this.state = 'error'; this.error = 'WhatsApp לא ענה. נסו שוב'; this.close(); }
    }, 40000);
    return this.view();
  }

  async cancel() {
    await this.close();
    if (!(await this.isRegistered())) await fs.rm(this.authDir, { recursive: true, force: true });
    this.state = 'idle';
    return this.view();
  }

  async logout() {
    this.stopped = true;
    try { await this.sock?.logout(); } catch {}
    await this.close();
    await fs.rm(this.dir, { recursive: true, force: true });
    this.meta = { tamlulim: null, chats: {}, notices: {} };
    this.state = 'idle';
    this.worker.linked(this.sid, null, null).catch(() => {});
    return this.view();
  }

  /** Disconnects without unlinking (the bridge is stopping): the keys stay, and the next start reconnects. */
  async shutdown() {
    clearTimeout(this.saveTimer);
    await fs.writeFile(this.metaFile, JSON.stringify(this.meta)).catch(() => {});
    await this.close();
  }

  async close() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    const s = this.sock;
    this.sock = null;
    if (s) { try { s.ev.removeAllListeners(); s.end(undefined); } catch {} }
  }

  async connect() {
    this.stopped = false;
    await fs.mkdir(this.authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    if (this.state !== 'starting') this.state = 'connecting';
    const sock = makeWASocket({
      auth: state,
      logger: this.logger.child({ sid: this.sid }, { level: process.env.BAILEYS_LOG_LEVEL || 'warn' }),
      browser: Browsers.macOS('Chrome'),
      markOnlineOnConnect: false,   // the phone keeps getting notifications
      syncFullHistory: false,
      getMessage: async () => undefined,
    });
    this.sock = sock;
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', u => this.onConnection(sock, u).catch(e => this.logger.error(e)));
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      for (const m of messages) this.remember(m);
      if (type !== 'notify') return;
      for (const m of messages) this.queue = this.queue.then(() => this.onMessage(m)).catch(e => this.logger.error({ sid: this.sid, err: e.message }, 'voice message failed'));
    });
    sock.ev.on('messaging-history.set', ({ chats, contacts }) => { for (const c of chats || []) this.rememberChat(c.id, c.name); for (const c of contacts || []) this.rememberChat(c.id, c.name || c.notify, true); });
    sock.ev.on('chats.upsert', chats => { for (const c of chats) this.rememberChat(c.id, c.name); });
    sock.ev.on('contacts.upsert', cs => { for (const c of cs) this.rememberChat(c.id, c.name || c.notify, true); });
    sock.ev.on('contacts.update', cs => { for (const c of cs) if (c.id && (c.name || c.notify)) this.rememberChat(c.id, c.name || c.notify, true); });
  }

  async onConnection(sock, u) {
    if (sock !== this.sock) return;
    if (u.qr) {
      if (this.pairing) {
        if (!this.pairing.requested) {
          this.pairing.requested = true;
          try {
            this.code = formatCode(await sock.requestPairingCode(this.pairing.phone));
            this.state = 'code';
          } catch (e) {
            this.state = 'error';
            this.error = 'WhatsApp לא נתן קוד למספר הזה. בדקו את המספר (עם קידומת המדינה) ונסו שוב';
            this.logger.warn({ sid: this.sid, err: e.message }, 'pairing code refused');
          }
        }
      } else {
        this.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 360, errorCorrectionLevel: 'M' });
        this.state = 'qr';
      }
    }
    if (u.connection === 'open') {
      this.state = 'open';
      this.retries = 0;
      this.pairing = null;
      this.qr = this.code = this.error = null;
      const me = sock.user;
      this.logger.info({ sid: this.sid }, 'whatsapp linked');
      this.worker.linked(this.sid, jidDecode(me.id)?.user, me.name || me.notify || '').catch(() => {});
      await this.refreshSettings();
      this.ensureGroup().catch(e => this.logger.warn({ sid: this.sid, err: e.message }, 'group not created'));
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      const registered = await this.isRegistered();
      this.logger.info({ sid: this.sid, code, reason: DisconnectReason[code] || u.lastDisconnect?.error?.message }, 'whatsapp connection closed');
      if (code === DisconnectReason.connectionReplaced) {
        // Another copy of the bridge (or another program) connected with the same keys. Reconnecting would make the
        // two fight, and WhatsApp may then unlink the device.
        await this.close();
        this.state = 'error';
        this.error = 'החיבור נלקח על ידי עותק אחר של השירות. סגרו חלונות כפולים והפעילו מחדש';
        this.logger.error({ sid: this.sid }, 'another copy of the bridge is connected with this account: stop it, then restart this one');
        return;
      }
      if (code === DisconnectReason.loggedOut) {
        this.logger.warn({ sid: this.sid }, 'WhatsApp unlinked this device (from the phone, or it was not used for a long time)');
        // Unlinked from the phone (or never linked).
        await this.close();
        await fs.rm(this.authDir, { recursive: true, force: true });
        this.registered = false;
        this.state = registered ? 'logged_out' : 'expired';
        if (registered) this.worker.linked(this.sid, null, null).catch(() => {});
        return;
      }
      if (this.stopped) return;
      // Scanning / entering the code ends with "restart required": connect again with the new keys.
      if (code === DisconnectReason.restartRequired || registered) {
        const wait = code === DisconnectReason.restartRequired ? 0 : Math.min(60000, 2000 * 2 ** this.retries++);
        this.state = 'connecting';
        this.reconnectTimer = setTimeout(() => this.connect().catch(e => this.logger.error(e)), wait);
        return;
      }
      // The QR / code ran out before it was used.
      await this.close();
      this.state = 'expired';
    }
  }

  // ---------- the chats' names, for choosing them in the dashboard ----------

  rememberChat(id, name, contact = false) {
    if (!id || /@(broadcast|newsletter)$/.test(id) || id === 'status@broadcast') return;
    id = bareJid(id);
    const c = this.meta.chats[id] || (this.meta.chats[id] = { ts: 0 });
    if (name && (!c.name || !contact)) c.name = String(name).slice(0, 80);
    const keys = Object.keys(this.meta.chats);
    if (keys.length > MAX_CHATS * 2) {
      keys.sort((a, b) => (this.meta.chats[b].ts || 0) - (this.meta.chats[a].ts || 0)).slice(MAX_CHATS).forEach(k => delete this.meta.chats[k]);
    }
    this.saveMeta();
  }
  remember(m) {
    const id = m.key?.remoteJid;
    if (!id || /@(broadcast|newsletter)$/.test(id)) return;
    this.rememberChat(id, !isGroupJid(id) && !m.key.fromMe ? m.pushName : null, true);
    const c = this.meta.chats[bareJid(id)];
    if (c) { c.ts = Math.max(c.ts || 0, Number(m.messageTimestamp) || 0); if (m.key.remoteJidAlt) c.alt = bareJid(m.key.remoteJidAlt); }
  }

  async chats() {
    if (this.state !== 'open') throw Object.assign(new Error('WhatsApp לא מחובר'), { code: 'not_linked' });
    const groups = Object.values(await this.sock.groupFetchAllParticipating())
      .filter(g => g.id !== this.meta.tamlulim)
      .map(g => ({ id: g.id, name: g.subject || 'קבוצה', size: g.participants?.length || 0 }))
      .sort((a, b) => a.name.localeCompare(b.name, 'he'));
    const meUser = jidDecode(this.sock.user.id)?.user;
    const people = Object.entries(this.meta.chats)
      .filter(([id]) => !isGroupJid(id) && jidDecode(id)?.user !== meUser)
      .map(([id, c]) => ({ id, name: c.name || '', phone: id.endsWith('@s.whatsapp.net') ? id.split('@')[0] : (c.alt || '').split('@')[0], ts: c.ts || 0 }))
      .filter(c => c.name || c.phone)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, MAX_CHATS);
    return { groups, chats: people };
  }

  // ---------- the "תמלולים" group ----------

  async ensureGroup() {
    if (this.meta.tamlulim) {
      // Still there and still mine?
      try { await this.sock.groupMetadata(this.meta.tamlulim); return; } catch { this.meta.tamlulim = null; }
    }
    let id;
    try {
      const g = await this.sock.groupCreate(GROUP_NAME, []);
      id = g.id;
    } catch (e) {
      this.logger.warn({ sid: this.sid, err: e.message }, 'a group with only me was refused; using my own chat');
      return; // without a group, transcripts go to the "message yourself" chat
    }
    this.meta.tamlulim = id;
    this.saveMeta();
    await this.sock.groupUpdateDescription(id, GROUP_ABOUT).catch(() => {});
    if (this.logo) await this.sock.updateProfilePicture(id, this.logo).catch(e => this.logger.warn({ err: e.message }, 'group picture not set'));
    await this.sock.sendMessage(id, { text: '👋 ברוכים הבאים לתמלולי בוואטסאפ!\nכאן יופיעו התמלולים של הודעות קוליות, לפי מה שבחרתם באתר.' }).catch(() => {});
  }

  /** Where "send it to me" goes: the תמלולים group, or else my own chat. */
  digestJid() {
    return this.meta.tamlulim || jidNormalizedUser(this.sock.user.id);
  }

  // ---------- voice messages ----------

  async onMessage(m) {
    if (!this.sock || this.state !== 'open' || !m.message) return;
    const content = normalizeMessageContent(m.message);
    const voice = voiceOf(content);
    if (!voice) return;
    const chat = m.key.remoteJid;
    const log = this.logger.child({ sid: this.sid, chat, id: m.key.id });
    log.info({ seconds: voice.seconds, fromMe: !!m.key.fromMe }, '🎙️ voice message received');
    if (!this.settings) await this.refreshSettings();
    if (!this.settings) return log.warn('skipped: the settings could not be loaded from the site (see the warning above)');
    if (!this.allowed) return log.warn('skipped: the site says this account may not use the service (WA_ALLOWED_EMAILS)');
    const plan = decide(this.settings, { chat, chatAlt: m.key.remoteJidAlt, fromMe: !!m.key.fromMe }, this.meta.tamlulim);
    if (!plan) return log.info({ reason: skipReason(this.settings, chat, !!m.key.fromMe, this.meta.tamlulim) }, 'skipped by the settings');

    const isGroup = isGroupJid(chat);
    const chatName = isGroup ? await this.groupName(chat) : (this.meta.chats[bareJid(chat)]?.name || m.pushName || '');
    const sender = m.key.fromMe ? 'אני' : (m.pushName || (isGroup ? '' : chatName));
    const seconds = Number(voice.seconds) || 0;

    let audio = new Uint8Array(0);
    if (seconds <= (this.settings.maxMinutes || 10) * 60) {
      audio = await downloadMediaMessage(m, 'buffer', {}, { logger: this.logger, reuploadRequest: this.sock.updateMediaMessage });
      log.info({ bytes: audio.length }, 'audio downloaded, sending to the site');
    }
    let r;
    try {
      r = await this.worker.transcribe(this.sid, audio, { seconds, chat: chatName, sender, isGroup, mimetype: voice.mimetype });
    } catch (e) {
      log.warn({ code: e.code, status: e.status, err: e.message }, 'the site did not transcribe it');
      if (['quota', 'stale', 'phone_required', 'not_allowed'].includes(e.code)) await this.notice(e.code, '⚠️ ' + e.message);
      return;
    }
    log.info({ chars: (r.text || '').length, credits: r.credits }, 'transcribed');
    await this.deliver(m, plan.deliver, r.text, { sender, chat: chatName, isGroup, seconds, ts: Number(m.messageTimestamp) });
    log.info({ deliver: plan.deliver }, '✅ sent');
  }

  async deliver(m, how, text, info) {
    const chat = m.key.remoteJid;
    if (how === 'chat') {
      await this.sock.sendMessage(chat, { text: inChatText(text) }, { quoted: m });
      return;
    }
    if (how === 'hidden') {
      try {
        await this.sendOnlyToMe(m, inChatText(text));
        return;
      } catch (e) {
        this.logger.warn({ sid: this.sid, err: e.message }, 'a message only I see failed; sending to the תמלולים group');
      }
    }
    await this.sock.sendMessage(this.digestJid(), { text: digestText(text, info) });
  }

  /**
   * A reply in the same chat that only my own devices receive (my phone, WhatsApp Web/Desktop): an ordinary message
   * to the chat whose recipients are my devices alone, so the other side never gets it and it shows one tick.
   * Not an official WhatsApp feature. Throws if WhatsApp's server refuses it (the caller then uses the group).
   */
  async sendOnlyToMe(m, text) {
    const sock = this.sock;
    const chat = m.key.remoteJid;
    const { id: meId, lid: meLid } = sock.authState.creds.me;
    const lidChat = isLidUser(m.key.participant || chat) || m.key.addressingMode === 'lid';
    const myself = lidChat && meLid ? jidNormalizedUser(meLid) : jidNormalizedUser(meId);
    // All my devices but this one (the bridge itself).
    const devices = await sock.getUSyncDevices([myself], true, false);
    const mine = [...new Set(devices.map(d => d.jid))].filter(j => j && j !== meId && j !== meLid);
    if (!mine.length) throw new Error('no device of mine to send to');

    const quotedFrom = m.key.fromMe ? myself : (m.key.participant || chat);
    const content = { extendedTextMessage: { text, contextInfo: { stanzaId: m.key.id, participant: quotedFrom, quotedMessage: m.message } } };
    // In a private chat my other devices learn the chat from deviceSentMessage; in a group from the stanza itself.
    const payload = isGroupJid(chat) ? content : { deviceSentMessage: { destinationJid: chat, message: content } };
    await sock.assertSessions(mine, false);
    const { nodes, shouldIncludeDeviceIdentity } = await sock.createParticipantNodes(mine, payload, {});
    if (!nodes.length) throw new Error('could not encrypt for my devices');

    const id = generateMessageIDV2(meId);
    const stanza = { tag: 'message', attrs: { id, to: chat, type: 'text' }, content: [{ tag: 'participants', attrs: {}, content: nodes }] };
    if (shouldIncludeDeviceIdentity) stanza.content.push({ tag: 'device-identity', attrs: {}, content: encodeSignedDeviceIdentity(sock.authState.creds.account, true) });
    const ack = waitForAck(sock, id, 15000);
    await sock.sendNode(stanza);
    await ack;
    this.logger.info({ sid: this.sid, devices: mine.length }, 'only-me message accepted by WhatsApp');
  }

  async groupName(jid) {
    try { return (await this.sock.groupMetadata(jid)).subject || ''; } catch { return this.meta.chats[jid]?.name || ''; }
  }

  // A problem the user has to fix (no minutes left...), said at most every few hours.
  async notice(kind, text) {
    const last = this.meta.notices[kind] || 0;
    if (Date.now() - last < NOTICE_EVERY) return;
    this.meta.notices[kind] = Date.now();
    this.saveMeta();
    await this.sock.sendMessage(this.digestJid(), { text }).catch(() => {});
  }
}

function skipReason(settings, chat, fromMe, tamlulim) {
  if (!settings.enabled) return 'the service is paused on the site';
  if (chat === tamlulim) return 'this is the תמלולים group';
  if (fromMe && !settings.own) return 'my own voice message (turn on "גם הודעות קוליות שאני שולח")';
  const rule = isGroupJid(chat) ? settings.groups : settings.private;
  if (rule.mode === 'off') return (isGroupJid(chat) ? 'groups' : 'private chats') + ' are off';
  return 'this chat is not in the chosen list (' + rule.mode + ')';
}

// The server's answer to a message I sent: resolves on success, throws on an error (e.g. 479) or silence.
function waitForAck(sock, id, ms) {
  return new Promise((resolve, reject) => {
    const done = (fn, v) => { clearTimeout(timer); sock.ws.off('CB:ack,class:message', on); fn(v); };
    const on = node => {
      if (node.attrs?.id !== id) return;
      if (node.attrs.error) done(reject, Object.assign(new Error('WhatsApp refused it (' + node.attrs.error + ')'), { code: node.attrs.error }));
      else done(resolve);
    };
    const timer = setTimeout(() => done(reject, new Error('no answer from WhatsApp')), ms);
    sock.ws.on('CB:ack,class:message', on);
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
