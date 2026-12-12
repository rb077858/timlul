// What to do with a voice message, from the user's settings on the site. Pure functions, tested in test/rules.test.mjs.
//
// settings (the same shape src/whatsapp.js keeps):
//   { enabled, model, language, maxMinutes, own,
//     private: { mode: all|only|except|off, deliver: hidden|tamlulim|chat, list: [{id, name}] },
//     groups:  { mode: all|only|except|off, deliver: hidden|tamlulim|chat, list: [{id, name}] } }

export const isGroupJid = jid => String(jid || '').endsWith('@g.us');
const SKIP = /(@broadcast|@newsletter)$/;

// "972501234567:12@s.whatsapp.net" and "972501234567@s.whatsapp.net" are the same person.
export const bareJid = jid => {
  const s = String(jid || '');
  const at = s.indexOf('@');
  if (at < 0) return s;
  return s.slice(0, at).split(':')[0] + s.slice(at);
};

/** Is it a voice message (recorded in WhatsApp, not an attached audio file)? Returns its audioMessage or null. */
export function voiceOf(content) {
  const a = content?.audioMessage;
  return a && a.ptt ? a : null;
}

/**
 * Should this message be transcribed, and where does the text go?
 * msg: { chat, chatAlt, fromMe }   tamlulim: the id of the user's own "תמלולים" group (never transcribed itself)
 * Returns { deliver } or null.
 */
export function decide(settings, msg, tamlulim) {
  if (!settings || !settings.enabled) return null;
  const chat = bareJid(msg.chat);
  if (!chat || SKIP.test(chat)) return null;
  if (tamlulim && chat === tamlulim) return null;
  if (msg.fromMe && !settings.own) return null;
  const rule = isGroupJid(chat) ? settings.groups : settings.private;
  if (!rule || rule.mode === 'off') return null;
  const ids = new Set([chat, bareJid(msg.chatAlt)].filter(Boolean));
  const listed = (rule.list || []).some(x => ids.has(bareJid(x.id)));
  if (rule.mode === 'only' && !listed) return null;
  if (rule.mode === 'except' && listed) return null;
  return { deliver: rule.deliver || 'tamlulim' };
}

const pad = n => String(n).padStart(2, '0');
export const duration = s => `${Math.floor((s || 0) / 60)}:${pad(Math.round(s || 0) % 60)}`;

/** The transcript as it is written back into the chat it came from (as a reply to the voice message). */
export function inChatText(text) {
  return `📝 *תמלול:*\n${text || '(לא נשמע דיבור)'}`;
}

/** The transcript as it is posted in the "תמלולים" group: who, where, when, and the text. */
export function digestText(text, { sender, chat, isGroup, seconds, ts }) {
  const when = new Date((ts || Date.now() / 1000) * 1000).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit', timeZone: process.env.TZ || 'Asia/Jerusalem' });
  const where = isGroup ? `${sender || 'מישהו'} · ${chat || 'קבוצה'}` : (sender || chat || 'שיחה פרטית');
  return `🎙️ *${where}*\n${when} · ${duration(seconds)}\n\n${text || '(לא נשמע דיבור)'}`;
}

/** A pairing code as WhatsApp shows it: ABCD-1234. */
export const formatCode = code => {
  const c = String(code || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  return c.length === 8 ? c.slice(0, 4) + '-' + c.slice(4) : c;
};
