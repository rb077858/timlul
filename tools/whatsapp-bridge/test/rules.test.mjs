import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, voiceOf, bareJid, digestText, inChatText, formatCode, duration } from '../src/rules.mjs';

const base = {
  enabled: true, own: false, maxMinutes: 10,
  private: { mode: 'all', deliver: 'hidden', list: [] },
  groups: { mode: 'off', deliver: 'tamlulim', list: [] },
};
const s = over => ({ ...base, ...over });
const P = '972501111111@s.whatsapp.net', G = '120363000000000000@g.us';

test('only voice messages (ptt), not audio files', () => {
  assert.ok(voiceOf({ audioMessage: { ptt: true, seconds: 3 } }));
  assert.equal(voiceOf({ audioMessage: { ptt: false } }), null);
  assert.equal(voiceOf({ conversation: 'hi' }), null);
});

test('private chats: all / only / except / off', () => {
  assert.deepEqual(decide(base, { chat: P }), { deliver: 'hidden' });
  assert.equal(decide(s({ private: { mode: 'off' } }), { chat: P }), null);
  const list = [{ id: P, name: 'דנה' }];
  assert.ok(decide(s({ private: { mode: 'only', deliver: 'chat', list } }), { chat: P }));
  assert.equal(decide(s({ private: { mode: 'only', list } }), { chat: '972502222222@s.whatsapp.net' }), null);
  assert.equal(decide(s({ private: { mode: 'except', list } }), { chat: P }), null);
  assert.ok(decide(s({ private: { mode: 'except', list } }), { chat: '972502222222@s.whatsapp.net' }));
});

test('a chat chosen by phone number matches the same chat addressed by LID, and device suffixes are ignored', () => {
  const list = [{ id: P, name: 'דנה' }];
  assert.ok(decide(s({ private: { mode: 'only', list } }), { chat: '123456789@lid', chatAlt: '972501111111:3@s.whatsapp.net' }));
  assert.equal(bareJid('972501111111:12@s.whatsapp.net'), P);
});

test('groups follow their own rule and delivery', () => {
  assert.equal(decide(base, { chat: G }), null);
  assert.deepEqual(decide(s({ groups: { mode: 'all', deliver: 'chat', list: [] } }), { chat: G }), { deliver: 'chat' });
  assert.equal(decide(s({ groups: { mode: 'except', list: [{ id: G }] } }), { chat: G }), null);
});

test('never: own messages (unless asked), the תמלולים group itself, status, channels, a disabled service', () => {
  assert.equal(decide(base, { chat: P, fromMe: true }), null);
  assert.ok(decide(s({ own: true }), { chat: P, fromMe: true }));
  const all = s({ groups: { mode: 'all', deliver: 'chat', list: [] } });
  assert.equal(decide(all, { chat: G }, G), null);
  assert.equal(decide(all, { chat: 'status@broadcast' }), null);
  assert.equal(decide(all, { chat: '1203@newsletter' }), null);
  assert.equal(decide(s({ enabled: false }), { chat: P }), null);
  assert.equal(decide(null, { chat: P }), null);
});

test('texts', () => {
  assert.match(inChatText('שלום'), /תמלול[\s\S]*שלום/);
  assert.match(inChatText(''), /לא נשמע/);
  const d = digestText('שלום', { sender: 'דנה', chat: 'משפחה', isGroup: true, seconds: 75, ts: 1700000000 });
  assert.match(d, /דנה · משפחה/);
  assert.match(d, /1:15/);
  assert.equal(duration(5), '0:05');
  assert.equal(formatCode('abcd1234'), 'ABCD-1234');
});
