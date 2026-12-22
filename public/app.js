import { decodeToMono, planChunks, encodeWav } from './audio.js';
import { initSummary } from './summary.js';
import { buildDoc, exportDoc, exportFolder, folderZip, toBase64, speakersOf, SPEAKER_COLORS } from './export.js';
import { initDrive } from './drive.js';
import { initLibrary } from './library.js';
import { transcribeBySpeaker } from './speakers.js';
import { initTranslate } from './translate.js';

const $ = id => document.getElementById(id);
const CONCURRENCY = 3;
let library = null; // the saved transcripts and folders (library.js)

let config = null;
let auth = null;
let me = null;
let currentFile = null;
let busy = false;
let catalog = null; // the plans for sale, from reem.bi (auth.billing.catalog())
let coupon = null;  // an applied coupon, from auth.billing.checkCoupon()
const PENDING_COUPON = 'timlul:coupon';

// ---------- startup ----------

init();

async function init() {
  // Sign-in starts at once, next to the config request (after coming back from the login page the SDK has a
  // code to exchange, and that should not wait for the config).
  const configLoaded = fetch('/api/config').then(r => r.json()).catch(() => ({ ssoClientId: 'timlul', strongWeight: 2, planDefaults: {} }));
  if (window.ReemAuth) auth = window.ReemAuth.init({ clientId: 'timlul' });
  config = await configLoaded;
  renderStaticConfig();

  if (!window.ReemAuth) {
    $('authLoading').hidden = true;
    $('sdkError').hidden = false;
    return;
  }
  if (config.ssoClientId !== 'timlul') auth = window.ReemAuth.init({ clientId: config.ssoClientId });
  auth.billing.catalog().then(c => { catalog = c; renderStaticConfig(); renderPlans(); })
    .catch(() => { $('plansGrid').textContent = 'לא הצלחנו לטעון את התוכניות. נסו לרענן.'; });
  auth.onChange(onUser);

  $('loginBtn').onclick = () => auth.login();
  $('heroLogin').onclick = () => auth.login();
  $('logoutBtn').onclick = () => auth.logout();
  bindWorkspace();
  bindCoupon();
}

function renderStaticConfig() {
  document.querySelectorAll('.strong-weight').forEach(el => { el.textContent = config.strongWeight; });
  $('strongNote').textContent = `המודל החזק ביותר. דקה = ${config.strongWeight} דקות מהמכסה`;
  // No free plan: new users get a one-time gift (reem.bi dashboard → Plans → welcome gift).
  const gift = Number(catalog?.welcome?.minutes) || 0;
  const free = catalog && catalog.free && planInfo(catalog.free);
  const cta = $('heroCta').querySelector('.small');
  if (free && free.credits > 0) cta.textContent = `${free.credits} דקות חינם בכל חודש, בלי כרטיס אשראי`;
  else if (gift > 0) cta.textContent = `${gift} דקות מתנה להתחלה, בלי כרטיס אשראי`;
  else cta.textContent = 'בלי כרטיס אשראי עד שבוחרים תוכנית';
}

async function onUser(user) {
  if (user === undefined) return; // still loading
  $('authLoading').hidden = true;
  $('loginBtn').hidden = !!user;
  $('userMenu').hidden = !user;
  $('heroCta').hidden = !!user;
  // Signed in: the workspace replaces the pitch (product picture and "how it works").
  $('heroShot').hidden = !!user;
  $('how').hidden = !!user;
  $('hero').classList.toggle('signed-in', !!user);
  $('workspace').hidden = !user;

  if (!user) {
    me = null;
    library?.reset();
    renderPlans();
    return;
  }
  $('accountLink').textContent = user.name || user.email;
  $('accountLink').href = auth.accountUrl();
  chatIdentify(user);
  await refreshMe();
  library.load();
  applyPendingCoupon();
}

// ---------- API ----------

async function api(path, options = {}) {
  const token = await auth.getToken();
  const headers = { ...(options.headers || {}), Authorization: 'Bearer ' + token };
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    options = { ...options, body: JSON.stringify(options.json) };
  }
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || 'שגיאה (' + res.status + ')');
    err.status = res.status;
    err.code = data.error;
    err.data = data;
    if (res.status === 401) auth.login();
    throw err;
  }
  return data;
}

// fresh: right after a payment / coupon / cancel, skip the server's one-minute cache.
async function refreshMe(fresh) {
  try {
    me = await api('/api/me' + (fresh ? '?fresh=1' : ''));
  } catch (e) {
    toast(e.message);
    return;
  }
  renderQuota();
  if (planSignature() !== plansSignature) renderPlans();
  $('adminLink').hidden = !me.isAdmin;
  // WhatsApp voice messages: only shown to whom the server allows it (in testing).
  $('waLink').hidden = !me.whatsapp;
}

// ---------- quota card ----------

function fmtDate(ts) {
  return new Date(ts).toLocaleDateString('he-IL', { day: 'numeric', month: 'long', year: 'numeric' });
}

function fmtMinutes(n) {
  return n >= 10 ? Math.floor(n).toLocaleString('he-IL') : (Math.floor(n * 10) / 10).toLocaleString('he-IL');
}

function renderQuota() {
  if (!me) return;
  $('planName').textContent = me.plan.name;
  $('remaining').textContent = me.unlimited ? '∞' : fmtMinutes(me.remaining);
  const noPlan = !me.unlimited && !me.plan.credits;
  const extraAll = me.packs?.balance || 0;
  // Without a plan the bar shows the welcome gift / extra minutes instead of a monthly quota.
  const pct = me.unlimited ? 0 : me.plan.credits ? Math.min(100, (me.used / me.plan.credits) * 100)
    : (me.packs?.bonus || 0) > 0 ? Math.min(100, Math.max(0, (1 - (me.packs?.usable || 0) / me.packs.bonus) * 100)) : 100;
  $('quotaBar').style.width = pct + '%';

  const sub = me.subscription;
  const active = sub && sub.status === 'ACTIVE';
  let detail = me.unlimited
    ? `נוצלו ${fmtMinutes(me.used)} דקות. ללא הגבלה. `
    : noPlan ? (me.remaining > 0 ? 'דקות מתנה להתחלה, במודל המהיר. ' : 'נגמרו דקות המתנה. כדי להמשיך לתמלל, בחרו תוכנית. ')
    : `נוצלו ${fmtMinutes(me.used)} מתוך ${me.plan.credits} דקות. `;
  if (active) detail += `המנוי מתחדש ב-${fmtDate(sub.paid_until * 1000 - 86400000)}. `;
  else if (sub && sub.status === 'CANCELLED') detail += `המנוי בוטל ופעיל עד ${fmtDate(sub.paid_until * 1000)}. `;
  else if (me.planExpiresAt) detail += `התוכנית בתוקף עד ${fmtDate(me.planExpiresAt)}. `;
  if (!me.unlimited && !noPlan) detail += `המכסה מתחדשת ב-${fmtDate(me.periodEnd)}. `;
  const extra = extraAll;
  const usable = me.packs?.usable ?? (me.packs?.allowed ? extra : 0);
  if (extra > 0 && !me.unlimited && !noPlan) {
    if (usable >= extra - 0.01) detail += `כולל ${fmtMinutes(extra)} דקות נוספות, שנכנסות לפעולה אחרי המכסה החודשית.`;
    else if (usable > 0) detail += `כולל ${fmtMinutes(usable)} דקות נוספות. עוד ${fmtMinutes(extra - usable)} דקות מחבילות שמורות לך, וזמינות עם מנוי לתוכנית Premium.`;
    else detail += `${fmtMinutes(extra)} דקות מחבילות שמורות לך, וזמינות עם מנוי לתוכנית Premium.`;
  }
  if (me.phoneRequired) detail = 'כדי לתמלל צריך לאמת מספר טלפון בחשבון. ';
  $('quotaDetail').textContent = detail;
  if (me.phoneRequired) {
    const a = document.createElement('a');
    a.href = auth.accountUrl(); a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'לאימות הטלפון';
    $('quotaDetail').append(a);
  }
  renderPartner();
  $('cancelBtn').hidden = !active;
  applyFeatures();
}

// The partner program is switched on and off in reem.bi (dashboard → Partners), not here.

// What each side gets and when, as chosen in the dashboard for this screen.
function renderGets(id, view) {
  const rows = [['אתם מקבלים', view?.partner], ['החבר שלכם מקבל', view?.friend]].filter(([, g]) => g && g.what);
  $(id).hidden = !rows.length;
  $(id).replaceChildren(...rows.map(([who, g]) => {
    const li = document.createElement('li');
    const b = document.createElement('b');
    b.textContent = who + ': ';
    li.append(b, g.what + (g.when ? `, ${g.when}` : ''));
    return li;
  }));
}

// A partner (reem.bi dashboard → Partners) sees their link and code, and who joined through it.
function renderPartner() {
  renderPartnerJoin();
  const box = $('partnerBox');
  const a = me?.affiliate;
  box.hidden = !a || !a.active;
  if (box.hidden) return;
  $('partnerLink').value = a.link;
  $('partnerCode').textContent = a.code;
  const view = me.partnerDisplay?.mine;
  $('partnerTitle').textContent = view?.title || 'הקישור שלך לשיתוף';
  $('partnerText').textContent = view?.text || 'מי שנרשם לתמלולי לראשונה דרך הקישור נרשם כחבר שהבאת.';
  $('partnerCodeRow').hidden = view?.code === false;
  renderGets('partnerGets', view);
  $('partnerStats').hidden = view?.stats === false && view?.paid === false;
  $('partnerStats').textContent = view?.stats === false
    ? `${a.paid || 0} מהחברים שהבאתם שילמו.`
    : a.referrals
    ? `הצטרפו דרכך ${a.referrals}${a.paid && view?.paid !== false ? `, ${a.paid} מהם עם מנוי או חבילה` : ''}. תודה!`
    : 'עוד לא הצטרפו דרכך. שתפו את הקישור!';
  $('partnerCopy').onclick = () => navigator.clipboard.writeText(a.link).then(() => toast('הקישור הועתק ✓'), () => $('partnerLink').select());
  $('partnerShare').hidden = !navigator.share;
  $('partnerShare').onclick = () => navigator.share({ title: 'תמלולי', text: 'תמלול אודיו לטקסט בעברית', url: a.link }).catch(() => {});
}

// Not a partner yet, and the program is open to everyone: a card to join (a random code is made).
function renderPartnerJoin() {
  const box = $('partnerJoin');
  const p = me?.partnerProgram;
  box.hidden = !p || !!me.affiliate;
  if (box.hidden) return;
  const view = me.partnerDisplay?.join;
  $('partnerJoinTitle').textContent = view?.title || 'תוכנית השותפים';
  renderGets('partnerJoinGets', view);
  const parts = [];
  if (view) parts.push(view.text || 'קבלו קישור אישי ושתפו אותו עם חברים.');
  else if (p.label) parts.push(`חברים שמצטרפים דרככם מקבלים: ${p.label}.`);
  if (!view && p.rewardMinutes) {
    parts.push(`ואתם מקבלים ${p.rewardMinutes.toLocaleString('he-IL')} דקות תמלול ${p.rewardOn === 'paid' ? 'על כל חבר שנרשם למנוי או קונה חבילה' : 'על כל חבר שמצטרף'}.`);
  }
  $('partnerJoinText').textContent = parts.join(' ') || 'קבלו קישור אישי לשיתוף עם חברים.';
  const btn = $('partnerJoinBtn');
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      await auth.affiliate.join();
      await refreshMe(true);
      renderQuota();
      toast('הצטרפת לתוכנית השותפים!');
    } catch (e) {
      if (e.message !== 'login') toast(e.message || 'לא הצלחנו לצרף אותך, נסו שוב');
    } finally {
      btn.disabled = false;
    }
  };
}

// The free plan has no accurate model and no email.
function applyFeatures() {
  const strong = document.querySelector('input[name="model"][value="strong"]');
  const canStrong = !!me?.features?.strong;
  strong.disabled = !canStrong;
  strong.closest('.model').classList.toggle('locked', !canStrong);
  if (!canStrong && strong.checked) document.querySelector('input[name="model"][value="fast"]').checked = true;
  $('strongNote').textContent = canStrong
    ? `המודל החזק ביותר. דקה = ${config.strongWeight} דקות מהמכסה`
    : 'זמין בתוכניות בתשלום';
  const canDiarize = !!me?.features?.diarize;
  $('diarize').disabled = !canDiarize;
  $('diarizeRow').classList.toggle('locked', !canDiarize);
  if (!canDiarize) $('diarize').checked = false;
  $('diarizeNote').textContent = canDiarize
    ? `התמלול יחולק לפי מי דיבר, עם שעות. דקה = ${config.strongWeight} דקות מהמכסה`
    : 'זמין בתוכניות בתשלום';
  syncModelChoice();
  $('ytBox').hidden = !config?.youtube;
  $('emailBtn').textContent = me?.features?.email ? 'שליחה למייל שלי' : 'שליחה למייל (בתוכניות בתשלום)';
}

// ---------- plans & PayPal (central billing of reem.bi, through the SDK) ----------

let plansSignature = null;

function planSignature() {
  return me ? [me.plan.key, me.subscription?.status || '', coupon?.code || '', me.unlimited, me.packs?.allowed].join(':') : null;
}

const planKey = id => String(id || '').split(':').pop();
const money = (v, c) => ({ ILS: '₪', USD: '$', EUR: '€' }[c] || (c || '') + ' ') + v;

// A catalog plan with its minutes and features (from its JSON in the dashboard, or the defaults).
function planInfo(p) {
  const key = planKey(p.id);
  const def = (config.planDefaults || {})[key] || (p.price ? { credits: 180, strong: true, email: true, summary: 1 } : { credits: 10, strong: false, email: false, summary: 0 });
  const f = p.features || {};
  return {
    ...p, key,
    credits: Number.isFinite(Number(f.minutes)) && f.minutes !== null && f.minutes !== '' && Number(f.minutes) >= 0 ? Number(f.minutes) : def.credits,
    strong: typeof f.strong === 'boolean' ? f.strong : def.strong,
    email: typeof f.email === 'boolean' ? f.email : def.email,
    summary: Number.isFinite(Number(f.summary)) && f.summary !== null && f.summary !== '' ? Number(f.summary) : def.summary || 0,
  };
}

function renderPlans() {
  if (!catalog) return;
  plansSignature = planSignature();
  const grid = $('plansGrid');
  grid.textContent = '';
  const subActive = me?.subscription?.status === 'ACTIVE';
  const plans = [...(catalog.free ? [{ ...catalog.free, price: 0 }] : []), ...catalog.plans].map(planInfo);
  const featured = plans.length > 2 ? plans[Math.min(2, plans.length - 1)].id : null;

  for (const plan of plans) {
    const card = document.createElement('div');
    const mine = me && !me.unlimited && me.plan.key === plan.key;
    card.className = 'plan' + (plan.id === featured ? ' featured' : '') + (mine ? ' current' : '');
    if (plan.id === featured) card.append(el('span', 'plan-badge', 'הכי משתלם'));
    card.append(el('h3', '', plan.name));
    const offer = coupon?.offers?.[plan.id] && !mine ? coupon.offers[plan.id] : null;
    const price = el('div', 'price', money(offer ? offer.first_price : plan.price, plan.currency || catalog.currency));
    if (offer) price.prepend(el('s', 'old-price', money(plan.price, plan.currency)));
    if (plan.price) price.append(el('small', '', ' / חודש'));
    card.append(price);
    if (offer) {
      card.append(el('div', 'offer', offer.months ? `${coupon.label}, אחר כך ${money(offer.regular_price, plan.currency)} לחודש` : coupon.label));
    }
    if (plan.description) card.append(el('div', 'muted small', plan.description));

    const ul = document.createElement('ul');
    const hours = plan.credits >= 120 ? ` (${+(plan.credits / 60).toFixed(1)} שעות)` : '';
    ul.append(el('li', '', `${plan.credits.toLocaleString('he-IL')} דקות תמלול בחודש${hours}`));
    ul.append(el('li', '', plan.strong ? 'מודל מהיר ומודל מדויק' : 'מודל מהיר בלבד'));
    ul.append(el('li', '', plan.email ? 'הורדה כ-TXT ושליחה למייל' : 'הורדה כ-TXT'));
    const summaryLine = ['', 'סיכום AI של כל תמלול', 'סיכום AI עם מצגות השיעור', 'סיכום AI של כמה שיעורים יחד, עם חומרים'][plan.summary] || '';
    if (summaryLine) ul.append(el('li', '', summaryLine));
    card.append(ul);

    if (me?.unlimited) {
      if (plan.price) card.append(el('div', 'state', 'יש לך גישה ללא הגבלה'));
    } else if (mine) {
      card.append(el('div', 'state', 'התוכנית הנוכחית שלך'));
    } else if (plan.price) {
      const slot = el('div', 'pp', '');
      card.append(slot);
      const ppId = offer ? offer.paypal_plan_id : plan.paypal_plan_id;
      if (!me) {
        const b = el('button', 'btn btn-ghost btn-block', 'התחברות להרשמה');
        b.onclick = () => auth ? auth.login() : null;
        slot.append(b);
      } else if (!catalog.paypal || !ppId) {
        slot.append(el('div', 'muted small center', 'ההרשמה תיפתח בקרוב'));
      } else {
        auth.billing.button(slot, ppId, {
          onSuccess: async () => {
            clearCoupon();
            await refreshMe(true);
            renderPlans();
            toast('המנוי הופעל, תודה!');
            $('workspace').scrollIntoView({ behavior: 'smooth' });
          },
          onError: err => showPlanNote(err && err.message && err.message !== 'login'
            ? 'התשלום לא הושלם: ' + err.message : 'התשלום לא הושלם. נסו שוב או בחרו אמצעי תשלום אחר.'),
        }).catch(e => slot.append(el('div', 'muted small center', e.message)));
        if (subActive) slot.append(el('div', 'muted small center', 'המנוי הנוכחי יבוטל אוטומטית'));
      }
    }
    grid.append(card);
  }
  renderPacks(plans);
}

// ---------- extra-minute packs (one-time payment, sold by reem.bi: dashboard → Packs) ----------
// Each pack's JSON there says how many minutes it gives: {"minutes": 100}.

function renderPacks(plans) {
  const box = $('packs');
  const packs = (catalog.packs || []).filter(p => Number(p.features?.minutes) > 0);
  // Packs show only to someone whose plan can buy them; everyone else sees just the plans.
  if (!packs.length || !me || !me.packs?.allowed) { box.hidden = true; return; }
  const myPlanId = me ? `${config.ssoClientId}:${me.plan.key}` : null;
  const forIds = [...new Set(packs.flatMap(p => p.plan_ids || []))];
  const forNames = plans.filter(p => forIds.includes(p.id)).map(p => p.name).join(' / ');
  $('packsFor').textContent = forNames ? 'חבילות למנויי ' + forNames : 'חבילות דקות';
  const grid = $('packsGrid');
  grid.textContent = '';
  for (const pack of packs) {
    const minutes = Number(pack.features.minutes);
    const card = el('div', 'plan', '');
    card.append(el('h3', '', pack.name || `${minutes.toLocaleString('he-IL')} דקות נוספות`));
    const price = el('div', 'price', money(pack.price, pack.currency || catalog.currency));
    price.append(el('small', '', ' חד-פעמי'));
    card.append(price);
    if (pack.description) card.append(el('div', 'muted small', pack.description));
    const ul = document.createElement('ul');
    ul.append(el('li', '', `${minutes.toLocaleString('he-IL')} דקות תמלול`));
    ul.append(el('li', '', `כ-${(pack.price / minutes * 100).toFixed(0)} אג׳ לדקה`));
    ul.append(el('li', '', 'לא מתאפסות בסוף החודש'));
    card.append(ul);
    const slot = el('div', 'pp', '');
    card.append(slot);
    const canBuy = me && (!pack.plan_ids?.length || pack.plan_ids.includes(myPlanId));
    if (!me) {
      const b = el('button', 'btn btn-ghost btn-block', 'התחברות');
      b.onclick = () => auth ? auth.login() : null;
      slot.append(b);
    } else if (me.unlimited) {
      card.append(el('div', 'state', 'יש לך גישה ללא הגבלה'));
      slot.remove();
    } else if (!canBuy) {
      slot.append(el('div', 'muted small center', `זמין למנויי ${forNames || 'תוכנית אחרת'}. בתוכניות אחרות משתלם יותר לשדרג`));
    } else if (!catalog.paypal) {
      slot.append(el('div', 'muted small center', 'הרכישה תיפתח בקרוב'));
    } else {
      auth.billing.packButton(slot, pack.id, {
        onSuccess: async () => {
          await refreshMe(true);
          toast(`נוספו ${minutes} דקות, תודה!`);
          $('workspace').scrollIntoView({ behavior: 'smooth' });
        },
        onError: err => showPlanNote(err && err.message && err.message !== 'login'
          ? 'התשלום לא הושלם: ' + err.message : 'התשלום לא הושלם. נסו שוב או בחרו אמצעי תשלום אחר.'),
      }).catch(e => slot.append(el('div', 'muted small center', e.message)));
    }
    grid.append(card);
  }
  box.hidden = false;
}

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text) e.textContent = text;
  return e;
}

function showPlanNote(text) {
  $('planNote').textContent = text;
  $('planNote').hidden = false;
}

// ---------- workspace ----------

function bindWorkspace() {
  const input = $('fileInput');
  const drop = $('drop');
  input.onchange = () => input.files[0] && pickFile(input.files[0]);
  ['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(t => drop.addEventListener(t, () => drop.classList.remove('over')));
  drop.addEventListener('drop', e => {
    e.preventDefault();
    if (e.dataTransfer.files[0]) pickFile(e.dataTransfer.files[0]);
  });

  $('startBtn').onclick = start;
  library = initLibrary({
    $, el, api, toast, fmtDate, openTranscript, canEmail: () => !!me?.features?.email, email: () => me?.user?.email || '', upgrade: () => { toast('שליחה במייל זמינה בתוכניות בתשלום'); $('plans').scrollIntoView({ behavior: 'smooth' }); },
    folderZip, toBase64,
    exportFolder: (name, items) => exportFolder(name, items).catch(e => { toast('לא הצלחנו ליצור את הקובץ'); console.error(e); }),
  });
  initSummary({ $, me: () => me, config: () => config, api, toast, bindExport, el, fmtDate, history: () => library.recent($('resultText').dataset.itemId), fetchText: id => library.getText(id), refreshMe, renderQuota });
  const bound = new WeakSet();
  const bindExportOnce = (menu, get) => { menu.__get = get; if (!bound.has(menu)) { bound.add(menu); bindExport(menu, () => menu.__get()); } };
  initTranslate({ $, me: () => me, config: () => config, api, toast, refreshMe, renderQuota, bindExportOnce });
  bindExport($('exportMenu'), () => buildDoc('transcript', $('resultText').value, { title: $('resultText').dataset.name || 'תמלול', seconds: Number($('resultText').dataset.seconds) || 0 }));
  $('resultText').addEventListener('change', renderSpeakers);
  // A transcript from the library: edits can be saved back to it.
  $('resultText').addEventListener('input', () => { $('saveEditBtn').hidden = !$('resultText').dataset.itemId; });
  $('saveEditBtn').onclick = async () => {
    const btn = $('saveEditBtn');
    btn.disabled = true;
    try { await library.updateText($('resultText').dataset.itemId, $('resultText').value); btn.hidden = true; toast('השינויים נשמרו בספרייה'); }
    catch (e) { toast(e.message); } finally { btn.disabled = false; }
  };
  $('diarize').onchange = syncModelChoice;
  initDrive({
    $, el, toast, showError, setProgress, pickFile, transcribeCore, keepAwake, refreshMe, openTranscript,
    ensureFolder: (name, parent) => library.ensureFolder(name, parent), saveItem: (name, text, seconds, folder) => library.saveItem(name, text, seconds, folder),
    exportFolder: (name, items) => exportFolder(name, items).catch(e => { toast('לא הצלחנו ליצור את הקובץ'); console.error(e); }),
    getToken: () => auth.getToken(), login: () => auth.login(), clientId: () => config?.driveClientId || '', picker: () => config?.drivePicker || null,
    isBusy: () => busy, setBusy: v => { busy = v; $('startBtn').disabled = v || !currentFile; },
  });
  $('ytBtn').onclick = fetchYoutube;
  $('ytUrl').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); fetchYoutube(); } });
  $('copyBtn').onclick = async () => {
    try { await navigator.clipboard.writeText($('resultText').value); toast('הועתק'); }
    catch { $('resultText').select(); document.execCommand('copy'); toast('הועתק'); }
  };
  $('emailBtn').onclick = () => {
    if (!me?.features?.email) {
      toast('שליחה במייל זמינה בתוכניות בתשלום');
      $('plans').scrollIntoView({ behavior: 'smooth' });
      return;
    }
    sendEmail();
  };
  $('cancelBtn').onclick = cancelSubscription;

  window.addEventListener('beforeunload', e => { if (busy) { e.preventDefault(); e.returnValue = ''; } });
}

function pickFile(file) {
  if (busy) return;
  currentFile = file;
  const mb = (file.size / 1024 / 1024).toFixed(1);
  $('fileInfo').textContent = `${file.name} · ${mb} MB`;
  $('fileInfo').hidden = false;
  $('startBtn').disabled = false;
  $('workError').hidden = true;
}

function setProgress(pct, text) {
  $('progress').hidden = false;
  $('progressBar').style.width = Math.round(pct) + '%';
  $('progressText').textContent = text;
}

// Shown next to the button and also as a message on screen: on a phone the notice may be far from where the user is looking.
function showError(text) {
  $('workError').textContent = text;
  $('workError').hidden = false;
  toast(text);
  $('workError').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

async function start() {
  if (!currentFile || busy) return;
  busy = true;
  $('startBtn').disabled = true;
  $('workError').hidden = true;
  $('resultCard').hidden = true;
  const wakeLock = await keepAwake();
  try {
    const r = await transcribeCore(currentFile, setProgress);
    const name = currentFile.name.replace(/\.[^.]+$/, '');
    if (r.text) showResult(r.text, name, r.seconds, !!r.stopped, r.note);
    if (r.stopped) throw r.stopped;
    setProgress(100, 'הסתיים ✓');
  } catch (e) {
    showError(e.message || 'משהו השתבש');
  } finally {
    busy = false;
    $('startBtn').disabled = !currentFile;
    try { await wakeLock?.release(); } catch { /* ignore */ }
    refreshMe();
  }
}

async function keepAwake() {
  try { return await navigator.wakeLock?.request('screen'); } catch { return null; }
}

// The settings chosen on the page (model, language, speakers, hint), as used for every file of a run.
function currentSettings() {
  const bySpeaker = $('diarize').checked && !$('diarize').disabled;
  const kind = bySpeaker ? 'strong' : document.querySelector('input[name="model"]:checked').value;
  return { bySpeaker, kind, lang: $('lang').value, hint: $('hint').value.trim() };
}

// One file, start to end: prepare it, check the quota, transcribe it in pieces.
// Returns { text, seconds, stopped, note }; throws what the user should read when nothing could be done.
async function transcribeCore(file, progress) {
  const { bySpeaker, kind, lang, hint } = currentSettings();
  const weight = kind === 'strong' ? config.strongWeight : 1;

  progress(2, 'מכין את הקובץ… (בקבצים גדולים זה יכול לקחת דקה)');
  await new Promise(r => setTimeout(r, 30));
  let samples;
  try {
    samples = await decodeToMono(file, { onStatus: text => progress(3, text) });
  } catch (e) {
    console.error('decoding failed:', e);
    throw new Error(e instanceof RangeError
      ? 'הקובץ גדול מדי לעיבוד במכשיר הזה. נסו קובץ אודיו (MP3/M4A) או מחשב.'
      : file.size > 250 * 1024 * 1024
        ? 'הקובץ גדול מאוד ולא הצלחנו לפענח אותו בדפדפן. אפשר להפיק ממנו קובץ שמע (MP3) קטן יותר, או לחתוך אותו לכמה חלקים.'
        : 'לא הצלחנו לקרוא את הקובץ. ודאו שזה קובץ אודיו או וידאו תקין, או המירו אותו ל-MP3.');
  }

  const chunks = planChunks(samples);
  const totalSeconds = chunks.reduce((s, c) => s + c.seconds, 0);
  if (!chunks.length) throw new Error('לא נמצא דיבור בקובץ.');
  const needed = (totalSeconds / 60) * weight;

  await refreshMe();
  if (me?.phoneRequired) throw new Error('כדי לתמלל צריך לאמת מספר טלפון בחשבון (login.reembir.com).');
  if (me && !me.unlimited && needed > me.remaining + 0.01) {
    const e = new Error(`הקובץ צריך ${fmtMinutes(needed)} דקות מהמכסה, ונותרו לך ${fmtMinutes(me.remaining)}. ` +
      (kind === 'strong' ? 'אפשר לנסות את המודל המהיר, או ' : '') +
      (me.packs?.allowed ? 'לקנות חבילת דקות נוספות למטה.' : 'לשדרג תוכנית למטה.'));
    e.quota = true;
    throw e;
  }

  const total = chunks.length;
  if (bySpeaker) {
    progress(5, `מתמלל ומזהה דוברים… 0 מתוך ${total} חלקים`);
    const r = await transcribeBySpeaker({
      chunks, samples, concurrency: CONCURRENCY,
      upload: (blob, refs) => uploadBySpeaker(blob, refs, lang),
      onProgress: (n, of) => progress(5 + (n / of) * 95, `מתמלל ומזהה דוברים… ${n} מתוך ${of} חלקים`),
    });
    return {
      text: r.text, seconds: totalSeconds, stopped: r.stopped || null,
      note: r.inconsistent ? 'ההקלטה ארוכה, ולכן ייתכן שדובר אחד קיבל כמה מספרים בחלקים שונים. אפשר לתת לאותם דוברים את אותו שם בשמות הדוברים למעלה.' : '',
    };
  }

  const texts = new Array(chunks.length).fill(null);
  let done = 0;
  let stopped = null;
  progress(5, `מתמלל… 0 מתוך ${total} חלקים`);

  let next = 0;
  async function worker() {
    while (next < total && !stopped) {
      const i = next++;
      const c = chunks[i];
      const blob = encodeWav(samples, c.start, c.end);
      try {
        texts[i] = await uploadChunk(blob, { kind, lang, hint });
      } catch (e) {
        stopped = stopped || e;
        return;
      }
      done++;
      progress(5 + (done / total) * 95, `מתמלל… ${done} מתוך ${total} חלקים`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, worker));
  return { text: texts.filter(t => t !== null).join('\n').trim(), seconds: totalSeconds, stopped, note: '' };
}

// One piece by speaker: a form with the audio and the clips of the speakers heard so far.
async function uploadBySpeaker(blob, refs, lang) {
  for (let attempt = 0; ; attempt++) {
    try {
      const form = new FormData();
      form.set('file', blob, 'audio.wav');
      for (const r of refs) { form.append('ref_name', r.name); form.append('ref', r.blob, 'ref.wav'); }
      return await api('/api/transcribe?' + new URLSearchParams({ diarize: '1', lang }), { method: 'POST', body: form });
    } catch (e) {
      const retryable = !e.status || e.status >= 500 || e.status === 429;
      if (!retryable || attempt >= 2) throw e;
      await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

// With "by speaker" the model is fixed (the accurate one), so the two cards are put aside.
function syncModelChoice() {
  const on = $('diarize').checked;
  document.querySelector('.models').classList.toggle('off', on);
}

async function uploadChunk(blob, { kind, lang, hint }) {
  const params = new URLSearchParams({ model: kind, lang });
  if (hint) params.set('prompt', hint);
  for (let attempt = 0; ; attempt++) {
    try {
      const data = await api('/api/transcribe?' + params, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: blob,
      });
      return data.text;
    } catch (e) {
      const retryable = !e.status || e.status >= 500 || e.status === 429;
      if (!retryable || attempt >= 2) throw e;
      await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

function showResult(text, name, seconds, partial, extraNote = '') {
  $('summaryCard').hidden = true;
  $('translateCard').hidden = true;
  $('trOut').hidden = true;
  $('resultText').value = text;
  $('resultText').dataset.name = name;
  $('resultText').dataset.seconds = String(Math.round(seconds || 0));
  const mins = Math.round(seconds / 60);
  $('resultMeta').textContent = `${name} · ${mins ? mins + ' דקות' : 'פחות מדקה'}`;
  const note = [partial ? 'התמלול חלקי: חלק מהקובץ לא תומלל (ראו את השגיאה למעלה).' : '', extraNote].filter(Boolean).join(' ');
  $('resultNote').hidden = !note;
  $('resultNote').textContent = note;
  renderSpeakers();
  $('resultCard').hidden = false;
  $('resultCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  $('resultText').dataset.itemId = '';
  $('saveEditBtn').hidden = true;
  library.saveItem(name, text, seconds).then(item => {
    if ($('resultText').dataset.name === name && $('resultText').value === text) $('resultText').dataset.itemId = item.id;
    toast('התמלול נשמר בספרייה');
  }).catch(e => toast('התמלול לא נשמר בספרייה: ' + e.message));
}

// The "הורדה" menu: Word, PDF or text, made from what is in the box now (edits included).
function bindExport(menu, getDoc) {
  const toggle = menu.querySelector('[data-export-toggle]');
  const list = menu.querySelector('.export-list');
  const close = () => { list.hidden = true; toggle.setAttribute('aria-expanded', 'false'); };
  toggle.onclick = e => { e.stopPropagation(); list.hidden = !list.hidden; toggle.setAttribute('aria-expanded', String(!list.hidden)); };
  document.addEventListener('click', e => { if (!menu.contains(e.target)) close(); });
  menu.addEventListener('keydown', e => { if (e.key === 'Escape') { close(); toggle.focus(); } });
  list.querySelectorAll('[data-format]').forEach(b => {
    b.onclick = async () => {
      close();
      const doc = getDoc();
      if (!doc.blocks.length) return toast('אין מה להוריד');
      try { await exportDoc(doc, b.dataset.format); } catch (e) { toast('לא הצלחנו ליצור את הקובץ'); console.error(e); }
    };
  });
}

// Names for the speakers: "דובר 1" becomes whatever they are called, in the text itself (so every export has it).
function renderSpeakers() {
  const speakers = speakersOf($('resultText').value);
  $('speakersBox').hidden = !speakers.length;
  const list = $('speakersList');
  list.textContent = '';
  speakers.forEach((name, i) => {
    const label = el('label', '', '');
    const dot = document.createElement('i');
    dot.style.setProperty('--c', '#' + SPEAKER_COLORS[i % SPEAKER_COLORS.length]);
    const input = document.createElement('input');
    input.type = 'text'; input.value = name; input.maxLength = 40; input.setAttribute('aria-label', 'שם ל' + name);
    input.onchange = () => {
      const next = input.value.replace(/\s*·\s*/g, ' ').replace(/\s+/g, ' ').trim();
      if (!next || next === name) { input.value = name; return; }
      const box = $('resultText');
      box.value = box.value.replace(/^(.{1,40}?) · (\d{1,2}:\d{2}(?::\d{2})?)$/gm, (m, who, t) => (who === name ? `${next} · ${t}` : m));
      renderSpeakers();
    };
    label.append(dot, input);
    list.append(label);
  });
}

// A YouTube link: the audio comes from the site's download service, and goes on like a chosen file.
async function fetchYoutube() {
  const link = $('ytUrl').value.trim();
  if (!link || busy) return;
  $('ytBtn').disabled = true;
  $('workError').hidden = true;
  setProgress(5, 'מביא את הסרטון מיוטיוב… (תלוי באורך, עד כמה דקות)');
  try {
    const res = await fetch('/api/youtube?url=' + encodeURIComponent(link), { headers: { Authorization: 'Bearer ' + (await auth.getToken()) } });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) auth.login();
      throw new Error(data.message || 'לא הצלחנו להביא את הסרטון');
    }
    const title = (() => { try { return decodeURIComponent(res.headers.get('x-title') || ''); } catch { return ''; } })() || 'סרטון מיוטיוב';
    const parts = [];
    let got = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.byteLength;
      setProgress(5 + Math.min(90, got / 1048576), `מוריד… ${(got / 1048576).toFixed(1)} MB`);
    }
    const type = res.headers.get('content-type') || 'audio/mp4';
    const ext = /webm/.test(type) ? 'webm' : /ogg/.test(type) ? 'ogg' : /mpeg/.test(type) ? 'mp3' : 'm4a';
    const file = new File(parts, title.replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 100) + '.' + ext, { type });
    pickFile(file);
    $('fileInfo').textContent = `${title} · ${(file.size / 1048576).toFixed(1)} MB · מיוטיוב`;
    $('progress').hidden = true;
    $('ytUrl').value = '';
  } catch (e) {
    $('progress').hidden = true;
    showError(e.message || 'לא הצלחנו להביא את הסרטון');
  } finally {
    $('ytBtn').disabled = false;
  }
}

async function sendEmail() {
  const btn = $('emailBtn');
  btn.disabled = true;
  try {
    const r = await api('/api/email', {
      method: 'POST',
      json: { text: $('resultText').value, filename: $('resultText').dataset.name || 'transcript' },
    });
    toast('נשלח ל-' + r.to);
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
  }
}

async function cancelSubscription() {
  if (!confirm('לבטל את המנוי? התוכנית תמשיך לעבוד עד סוף התקופה ששולמה, ולא יהיו חיובים נוספים.')) return;
  try {
    await auth.billing.cancel();
    await refreshMe(true);
    renderQuota();
    renderPlans();
    toast('המנוי בוטל');
  } catch (e) {
    toast(e.message);
  }
}

// ---------- coupons ----------

function bindCoupon() {
  const fromUrl = new URLSearchParams(location.search).get('coupon');
  // The coupon field stays folded until someone has a code.
  $('couponToggle').onclick = () => { $('couponRow').hidden = false; $('couponToggle').hidden = true; $('couponInput').focus(); };
  if (fromUrl) {
    $('couponRow').hidden = false; $('couponToggle').hidden = true;
    $('couponInput').value = fromUrl;
    try { sessionStorage.setItem(PENDING_COUPON, fromUrl); } catch { /* ignore */ }
  }
  $('couponBtn').onclick = () => applyCoupon($('couponInput').value);
  $('couponInput').onkeydown = e => { if (e.key === 'Enter') applyCoupon($('couponInput').value); };
}

// A code from the address, or else the discount of the partner who brought them: it waits 20 days, and is applied on every visit.
async function applyPendingCoupon() {
  let code = null;
  try { code = sessionStorage.getItem(PENDING_COUPON); sessionStorage.removeItem(PENDING_COUPON); } catch { /* ignore */ }
  if (code) {
    $('couponRow').hidden = false; $('couponToggle').hidden = true;
    $('couponInput').value = code;
    await applyCoupon(code);
  }
  const offer = me?.partnerOffer;
  if (!offer || coupon?.code === offer.code) return showOfferEnd();
  if (coupon) return; // another code they came with works: theirs to choose
  $('couponRow').hidden = false; $('couponToggle').hidden = true;
  $('couponInput').value = offer.code;
  await applyCoupon(offer.code);
  showOfferEnd();
}

function showOfferEnd() {
  if (coupon && coupon.code === me?.partnerOffer?.code) $('couponMsg').append(` ההנחה שלך בתוקף עד ${fmtDate(me.partnerOffer.expiresAt)}.`);
}

function couponMessage(text, isError) {
  const box = $('couponMsg');
  box.textContent = text;
  box.className = 'notice center' + (isError ? ' notice-error' : '');
  box.hidden = !text;
}

async function applyCoupon(code) {
  code = (code || '').trim();
  if (!code) return;
  if (!me) {
    try { sessionStorage.setItem(PENDING_COUPON, code); } catch { /* ignore */ }
    auth?.login();
    return;
  }
  $('couponBtn').disabled = true;
  try {
    coupon = await auth.billing.checkCoupon(code);
    if (coupon.type === 'referral') {
      // A partner's code: just say who sent you (and any gift). It's applied right away.
      const label = coupon.label;
      await auth.billing.redeem(coupon.code);
      clearCoupon();
      couponMessage('✓ ' + label);
      await refreshMe(true);
      renderQuota();
    } else if (coupon.type === 'gift') {
      couponMessage('🎁 ' + coupon.label);
      const btn = el('button', 'btn btn-primary', 'הפעלת המתנה');
      btn.style.marginInlineStart = '10px';
      btn.onclick = redeemGift;
      $('couponMsg').append(btn);
    } else {
      couponMessage('✓ ' + coupon.label + '. המחירים המעודכנים מופיעים בכרטיסים.');
    }
    renderPlans();
  } catch (e) {
    coupon = null;
    couponMessage(e.message, true);
    renderPlans();
  } finally {
    $('couponBtn').disabled = false;
  }
}

async function redeemGift(e) {
  e.currentTarget.disabled = true;
  try {
    await auth.billing.redeem(coupon.code);
    clearCoupon();
    await refreshMe(true);
    renderQuota();
    renderPlans();
    toast('המתנה הופעלה! 🎉');
    $('workspace').scrollIntoView({ behavior: 'smooth' });
  } catch (err) {
    couponMessage(err.message, true);
  }
}

function clearCoupon() {
  coupon = null;
  $('couponInput').value = '';
  couponMessage('');
}

// ---------- support chat (chat.reembir.com, loaded by index.html) ----------
// The signed-in user's reem.bi token lets the chat show agents a verified account, so they can help
// with it (gifts, packs, upgrades) without asking who it is.

function chatCall(name, ...args) {
  if (window.ReemChat && window.ReemChat.__loaded) return window.ReemChat[name](...args);
  window.ReemChat = window.ReemChat || {};
  (window.ReemChat.q = window.ReemChat.q || []).push([name, ...args]);
}

async function chatIdentify(user) {
  try {
    chatCall('identify', { name: user.name || '', email: user.email || '', token: await auth.getToken() });
  } catch { /* the chat is optional */ }
}

document.addEventListener('click', e => {
  if (e.target.closest('[data-chat-open]')) { e.preventDefault(); chatCall('open'); }
});

// Shows a transcript in the result card (from the library, or a file of a Drive folder).
function openTranscript(name, text, seconds, itemId = '') {
  $('summaryCard').hidden = true;
  $('translateCard').hidden = true;
  $('trOut').hidden = true;
  $('resultText').value = text;
  $('resultText').dataset.name = name;
  $('resultText').dataset.seconds = String(seconds || 0);
  $('resultText').dataset.itemId = itemId;
  $('saveEditBtn').hidden = true;
  renderSpeakers();
  $('resultMeta').textContent = name;
  $('resultNote').hidden = true;
  $('resultCard').hidden = false;
  $('resultCard').scrollIntoView({ behavior: 'smooth' });
}

let toastTimer;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, Math.min(9000, 3500 + text.length * 40));
}
