// The WhatsApp page (whatsapp.html): link WhatsApp (QR on a computer, an 8-character code on a phone), choose what
// is transcribed and where it goes, and see what was transcribed. The server side is src/whatsapp.js.
const $ = id => document.getElementById(id);
const LANGS = { '': 'זיהוי אוטומטי', he: 'עברית', en: 'אנגלית', ar: 'ערבית', ru: 'רוסית', fr: 'צרפתית', es: 'ספרדית', de: 'גרמנית', am: 'אמהרית', yi: 'יידיש' };
const STATUS = {
  ok: 'תומלל', quota: 'נגמרו הדקות', too_long: 'ארוכה מהמגבלה', failed: 'נכשל', stale: 'צריך להיכנס לאתר',
  not_allowed: 'לא פעיל', phone_required: 'צריך לאמת טלפון', bad_audio: 'שמע לא תקין', not_configured: 'לא מוגדר',
};

let auth = null;
let data = null;     // GET /api/wa
let settings = null;
let chats = null;    // { groups, chats } from the bridge, loaded when a picker opens
let pollTimer = null;
let saveTimer = null;

init();

async function init() {
  if (!window.ReemAuth) { show('pageError', 'מערכת ההתחברות לא זמינה כרגע. נסו לרענן.'); $('authLoading').hidden = true; return; }
  const config = await fetch('/api/config').then(r => r.json()).catch(() => ({}));
  auth = window.ReemAuth.init({ clientId: config.ssoClientId || 'timlul' });
  $('loginBtn').onclick = () => auth.login();
  auth.onChange(async user => {
    if (user === undefined) return;
    $('authLoading').hidden = true;
    if (!user) { $('signedOut').hidden = false; $('app').hidden = true; return; }
    $('signedOut').hidden = true;
    $('userName').hidden = false;
    $('userName').textContent = user.name || user.email;
    await load();
  });
  bind();
}

// ---------- API ----------

async function api(path, options = {}) {
  const headers = { Authorization: 'Bearer ' + (await auth.getToken()) };
  if (options.json !== undefined) { headers['Content-Type'] = 'application/json'; options = { ...options, body: JSON.stringify(options.json) }; }
  const res = await fetch(path, { ...options, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(body.message || 'שגיאה (' + res.status + ')');
    e.status = res.status; e.code = body.error;
    if (res.status === 401) auth.login();
    throw e;
  }
  return body;
}

async function load() {
  try {
    data = await api('/api/wa');
  } catch (e) {
    if (e.status === 404) { $('unavailable').hidden = false; return; }
    show('pageError', e.message);
    return;
  }
  settings = data.settings;
  $('app').hidden = false;
  render();
  if (['starting', 'qr', 'code', 'connecting'].includes(data.session?.state)) startPolling();
}

// ---------- rendering ----------

const linked = () => data?.session?.state === 'open';

function render() {
  const s = data.session;
  const online = data.online;
  $('offlineBanner').hidden = online;
  $('statusRow').hidden = false;
  const pill = $('statusPill');
  const [label, cls] = !online ? ['השירות כבוי', 'off'] : linked() ? (settings.enabled ? ['מחובר ופעיל', 'on'] : ['מחובר · מושהה', 'pause']) : s?.state === 'connecting' ? ['מתחבר…', 'pause'] : ['לא מחובר', 'off'];
  pill.textContent = label;
  pill.className = 'pill pill-' + cls;
  $('serviceNote').textContent = !online && data.saved?.phone ? `החשבון ‎+${data.saved.phone} שמור, ויחזור לפעול כשהשירות יופעל` : '';

  // Linking, or the linked account.
  const showLink = online && !linked() && s?.state !== 'connecting';
  $('linkCard').hidden = !showLink;
  $('accountCard').hidden = !(linked() || (!online && data.saved?.phone));
  if (showLink) renderLink(s);
  if (!$('accountCard').hidden) renderAccount();
  renderSettings();
  renderHistory();
}

function renderLink(s) {
  if (!renderLink.tab) selectTab(isPhone() ? 'code' : 'qr');
  const st = s?.state || 'idle';
  // "starting": the bridge is getting the QR or the code from WhatsApp (a few seconds); the page keeps asking.
  const startingQr = st === 'starting' && s.method !== 'code';
  const startingCode = st === 'starting' && s.method === 'code';
  // QR
  $('qrIdle').hidden = !(st === 'idle' || st === 'logged_out' || st === 'error' || st === 'code' || startingCode);
  $('qrImg').hidden = st !== 'qr';
  if (st === 'qr' && s.qr && $('qrImg').src !== s.qr) $('qrImg').src = s.qr;
  $('qrExpired').hidden = st !== 'expired';
  $('qrWait').hidden = !startingQr;
  $('codeBtn').disabled = startingCode;
  $('codeBtn').textContent = startingCode ? 'מבקשים קוד…' : 'קבלת קוד';
  // Code
  $('codeOut').hidden = st !== 'code';
  $('codeForm').hidden = st === 'code';
  if (st === 'code') $('codeValue').textContent = s.code || '';
  $('linkError').hidden = !s?.error;
  if (s?.error) $('linkError').textContent = s.error;
  if (st === 'logged_out' && !s?.error) { $('linkError').hidden = false; $('linkError').textContent = 'הוואטסאפ נותק מהטלפון. אפשר לחבר מחדש.'; }
}

function renderAccount() {
  const s = data.session || {};
  const name = s.name || data.saved?.name || 'הוואטסאפ שלי';
  const phone = s.phone || data.saved?.phone || '';
  $('acctName').textContent = name;
  $('acctPhone').textContent = phone ? '+' + phone : '';
  $('acctAvatar').textContent = (name.trim()[0] || 'W').toUpperCase();
  $('setEnabled').checked = !!settings.enabled;
  $('setEnabled').disabled = false;
  $('kpiCount').textContent = data.month?.count || 0;
  $('kpiMinutes').textContent = fmtMin((data.month?.seconds || 0) / 60);
  $('kpiLeft').textContent = data.remaining === null ? '∞' : fmtMin(data.remaining);
  $('groupNote').textContent = linked() ? (s.tamlulim ? 'קבוצת "תמלולים" נוצרה אצלכם בוואטסאפ' : 'תמלולים "אליי" נשלחים לשיחה "הודעה לעצמי"') : '';
  $('logoutBtn').hidden = !data.online;
}

function renderSettings() {
  setSeg('private.mode', settings.private.mode);
  setSeg('groups.mode', settings.groups.mode);
  setSeg('private.deliver', settings.private.deliver);
  setSeg('groups.deliver', settings.groups.deliver);
  setSeg('model', settings.model);
  for (const kind of ['private', 'groups']) {
    const mode = settings[kind].mode;
    document.querySelector(`.deliver[data-for="${kind}"]`).hidden = mode === 'off';
    const picker = document.querySelector(`.picker[data-kind="${kind}"]`);
    picker.hidden = !(mode === 'only' || mode === 'except');
    if (!picker.hidden) renderPicker(picker, kind);
  }
  const strongBtn = document.querySelector('[data-name="model"] [data-v="strong"]');
  strongBtn.disabled = !data.strongAllowed;
  $('modelNote').textContent = data.strongAllowed ? `מדויק: כל דקה = ${data.strongWeight} דקות מהמכסה` : 'המודל המדויק זמין בתוכניות בתשלום';
  $('setOwn').checked = !!settings.own;
  const lang = $('setLang');
  if (!lang.options.length) for (const v of data.languages || Object.keys(LANGS)) lang.add(new Option(LANGS[v] || v, v));
  lang.value = settings.language;
  $('setMax').value = settings.maxMinutes;
  $('setMaxOut').textContent = `${settings.maxMinutes} דקות לא מתומללת`;
}

function renderPicker(box, kind) {
  const list = settings[kind].list;
  const selected = new Set(list.map(x => x.id));
  const mode = settings[kind].mode;
  box.replaceChildren();
  const head = el('div', 'picker-head');
  head.append(el('span', 'field-label', mode === 'only' ? (kind === 'groups' ? 'הקבוצות שיתומללו' : 'השיחות שיתומללו') : (kind === 'groups' ? 'קבוצות שלא יתומללו' : 'שיחות שלא יתומללו')));
  head.append(el('span', 'muted small', list.length ? `${list.length} נבחרו` : 'עוד לא נבחר כלום'));
  box.append(head);

  // What's chosen, as chips (works also while the service is off).
  if (list.length) {
    const chips = el('div', 'chips');
    for (const x of list) {
      const c = el('button', 'chip', x.name || x.id.split('@')[0]);
      c.type = 'button';
      c.title = 'הסרה';
      c.append(el('span', 'chip-x', '×'));
      c.onclick = () => { settings[kind].list = list.filter(y => y.id !== x.id); changed(); };
      chips.append(c);
    }
    box.append(chips);
  }

  if (!data.online || !linked()) { box.append(el('p', 'muted small', 'כדי לבחור מהרשימה, הוואטסאפ צריך להיות מחובר והשירות פועל.')); return; }
  const search = el('input');
  search.type = 'search';
  search.placeholder = kind === 'groups' ? 'חיפוש קבוצה…' : 'חיפוש איש קשר או מספר…';
  search.className = 'picker-search';
  const ul = el('ul', 'picker-list');
  box.append(search, ul);
  const draw = () => {
    ul.replaceChildren();
    if (!chats) { ul.append(el('li', 'muted small', 'טוענים את השיחות…')); return; }
    const q = search.value.trim().toLowerCase();
    const items = (kind === 'groups' ? chats.groups : chats.chats)
      .filter(c => !q || (c.name || '').toLowerCase().includes(q) || (c.phone || '').includes(q.replace(/\D+/g, '') || '¤'))
      .slice(0, 80);
    if (!items.length) ul.append(el('li', 'muted small', 'לא נמצא'));
    for (const c of items) {
      const li = el('li');
      const label = el('label', 'pick');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = selected.has(c.id);
      cb.onchange = () => {
        const cur = settings[kind].list;
        settings[kind].list = cb.checked ? [...cur, { id: c.id, name: c.name || '+' + c.phone }] : cur.filter(y => y.id !== c.id);
        changed();
      };
      const txt = el('span', 'pick-name', c.name || '+' + c.phone);
      const sub = el('span', 'muted small', kind === 'groups' ? `${c.size} משתתפים` : (c.name && c.phone ? '+' + c.phone : ''));
      label.append(cb, txt, sub);
      li.append(label);
      ul.append(li);
    }
  };
  search.oninput = draw;
  draw();
  if (!chats) loadChats().then(draw);
}

async function loadChats() {
  try { chats = await api('/api/wa/chats'); } catch (e) { chats = { groups: [], chats: [] }; toast(e.message); }
}

function renderHistory() {
  const ul = $('history');
  ul.replaceChildren();
  const items = data.history || [];
  $('historyEmpty').hidden = items.length > 0;
  $('clearHistory').hidden = !items.length;
  for (const h of items) {
    const li = el('li', 'h-item' + (h.status === 'ok' ? '' : ' h-bad'));
    const top = el('div', 'h-top');
    const where = h.is_group ? `${h.sender || 'מישהו'} · ${h.chat || 'קבוצה'}` : (h.sender === 'אני' ? `אני → ${h.chat || ''}` : (h.chat || h.sender || 'שיחה פרטית'));
    top.append(el('strong', 'h-where', where));
    top.append(el('span', 'h-meta', `${fmtTime(h.ts)} · ${fmtDur(h.seconds)}${h.status === 'ok' ? ` · ${fmtMin(h.credits)} דק׳ מהמכסה` : ''}`));
    if (h.status !== 'ok') top.append(el('span', 'h-status', STATUS[h.status] || h.status));
    li.append(top);
    if (h.text) {
      const p = el('p', 'h-text', h.text);
      if (h.text.length > 220) { p.classList.add('clamp'); p.onclick = () => p.classList.toggle('clamp'); p.title = 'לחיצה להצגה מלאה'; }
      li.append(p);
    }
    ul.append(li);
  }
}

// ---------- linking ----------

function isPhone() {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || (matchMedia('(pointer: coarse)').matches && innerWidth < 900);
}

function selectTab(which) {
  renderLink.tab = which;
  for (const [tab, pane, key] of [['tabQr', 'paneQr', 'qr'], ['tabCode', 'paneCode', 'code']]) {
    $(tab).setAttribute('aria-selected', String(which === key));
    $(pane).hidden = which !== key;
  }
}

async function startLink(method) {
  $('linkError').hidden = true;
  let phone = '';
  if (method === 'code') {
    phone = normalizePhone($('phone').value);
    if (!phone) { show('linkError', 'כתבו מספר טלפון תקין, למשל 050-1234567'); $('phone').focus(); return; }
    $('codeBtn').disabled = true;
    $('codeBtn').textContent = 'מבקשים קוד…';
  } else {
    $('qrIdle').hidden = true; $('qrExpired').hidden = true; $('qrWait').hidden = false;
  }
  try {
    data.session = await api('/api/wa/link', { method: 'POST', json: { method, phone } });
    render();
    startPolling();
  } catch (e) {
    show('linkError', e.message);
    $('qrWait').hidden = true; $('qrIdle').hidden = false;
    $('codeBtn').disabled = false;
    $('codeBtn').textContent = 'קבלת קוד';
  }
}

// Israeli numbers as people write them (050-..., +972 50 ...) and others with their country code.
function normalizePhone(v) {
  let d = String(v || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  else if (d.startsWith('00')) d = d.slice(2);
  else if (/^0\d{8,9}$/.test(d)) d = '972' + d.slice(1);
  d = d.replace(/\D/g, '');
  return /^[1-9]\d{7,14}$/.test(d) ? d : '';
}

function stopPolling() { clearInterval(pollTimer); pollTimer = null; }

function startPolling() {
  clearInterval(pollTimer);
  let n = 0, misses = 0;
  pollTimer = setInterval(async () => {
    if (++n > 160) { stopPolling(); return; } // ~7 minutes
    if (document.hidden) return;
    try {
      const s = await api('/api/wa/session');
      misses = 0;
      const was = data.session?.state;
      data.session = s;
      if (s.state === 'open') {
        stopPolling();
        toast('הוואטסאפ מחובר! 🎉');
        await load();
        return;
      }
      if (!['starting', 'qr', 'code', 'connecting'].includes(s.state)) stopPolling();
      if (was !== s.state || s.state === 'qr') render();
    } catch (e) {
      // One missed answer can be a hiccup of the tunnel; three in a row means the service is off.
      if (e.code === 'offline' && ++misses >= 3) { data.online = false; render(); stopPolling(); }
    }
  }, 2000);
}

// ---------- settings ----------

function setSeg(name, value) {
  for (const b of document.querySelectorAll(`[data-name="${name}"] [data-v]`)) b.setAttribute('aria-checked', String(b.dataset.v === value));
}

function changed() {
  renderSettings();
  if (!$('accountCard').hidden) renderAccount();
  $('saveState').textContent = 'שומרים…';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 450);
}

async function save() {
  try {
    const r = await api('/api/wa/settings', { method: 'PUT', json: settings });
    settings = r.settings;
    data.settings = settings;
    $('saveState').textContent = 'נשמר ✓';
    render();
  } catch (e) {
    $('saveState').textContent = 'השמירה נכשלה';
    toast(e.message);
  }
}

function bind() {
  $('tabQr').onclick = () => selectTab('qr');
  $('tabCode').onclick = () => selectTab('code');
  $('qrStart').onclick = () => startLink('qr');
  $('qrRetry').onclick = () => startLink('qr');
  $('codeForm').onsubmit = e => { e.preventDefault(); startLink('code'); };
  $('codeAgain').onclick = async () => { stopPolling(); await api('/api/wa/cancel', { method: 'POST' }).catch(() => {}); data.session = { state: 'idle' }; render(); $('phone').focus(); };
  $('codeValue').onclick = async () => {
    try { await navigator.clipboard.writeText($('codeValue').textContent.replace('-', '')); toast('הקוד הועתק'); } catch {}
  };
  $('logoutBtn').onclick = async () => {
    if (!confirm('לנתק את הוואטסאפ מתמלולי? אפשר לחבר מחדש בכל רגע.')) return;
    try { await api('/api/wa/logout', { method: 'POST' }); toast('הוואטסאפ נותק'); chats = null; await load(); } catch (e) { toast(e.message); }
  };
  $('clearHistory').onclick = async () => {
    if (!confirm('למחוק את רשימת התמלולים האחרונים מהאתר? (בוואטסאפ הם נשארים)')) return;
    await api('/api/wa/history', { method: 'DELETE' }).catch(e => toast(e.message));
    data.history = [];
    renderHistory();
  };
  // Segmented controls and choice cards.
  for (const group of document.querySelectorAll('[data-name]')) {
    group.addEventListener('click', e => {
      const b = e.target.closest('[data-v]');
      if (!b || b.disabled || !settings) return;
      const [a, k] = group.dataset.name.split('.');
      if (k) settings[a][k] = b.dataset.v; else settings[a] = b.dataset.v;
      changed();
    });
    group.addEventListener('keydown', e => {
      if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      const btns = [...group.querySelectorAll('[data-v]:not(:disabled)')];
      const i = btns.indexOf(document.activeElement);
      if (i < 0) return;
      const next = btns[(i + (e.key === 'ArrowLeft' ? 1 : -1) + btns.length) % btns.length];
      next.focus(); next.click();
    });
  }
  $('setEnabled').onchange = e => { settings.enabled = e.target.checked; changed(); };
  $('setOwn').onchange = e => { settings.own = e.target.checked; changed(); };
  $('setLang').onchange = e => { settings.language = e.target.value; changed(); };
  $('setMax').oninput = e => { settings.maxMinutes = Number(e.target.value); $('setMaxOut').textContent = `${settings.maxMinutes} דקות לא מתומללת`; };
  $('setMax').onchange = () => changed();
  // Coming back to the tab: fresh state (e.g. linked meanwhile from the phone).
  document.addEventListener('visibilitychange', () => { if (!document.hidden && data && !pollTimer) load(); });
}

// ---------- helpers ----------

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}
function show(id, text) { $(id).textContent = text; $(id).hidden = false; }
const fmtMin = n => (Math.round((n || 0) * 10) / 10).toLocaleString('he-IL');
const fmtDur = s => `${Math.floor((s || 0) / 60)}:${String(Math.round(s || 0) % 60).padStart(2, '0')}`;
function fmtTime(ts) {
  const d = new Date(ts);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric' }) + ' ' + d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
}
let toastTimer;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
}
