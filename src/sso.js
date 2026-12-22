// reem.bi (login.reembir.com): who the user is and which plan they have on this site.
// Payments, coupons and plan changes all happen in reem.bi; the plan arrives here in userinfo.
import { PLAN_DEFAULTS, PAID_DEFAULT } from './plans.js';

const ssoUrl = env => env.SSO_URL || 'https://login.reembir.com';
export const clientId = env => env.SSO_CLIENT_ID || 'timlul';

const userCache = new Map(); // Authorization header -> { user, expires }

// fresh = skip the one-minute cache (right after a payment or a coupon).
export async function authenticate(request, env, { fresh = false } = {}) {
  const header = request.headers.get('Authorization') || '';
  if (!header.startsWith('Bearer ') || header.length < 15) return null;
  const cached = userCache.get(header);
  if (!fresh && cached && cached.expires > Date.now()) return cached.user;

  const res = await fetch(ssoUrl(env) + '/api/userinfo', { headers: { Authorization: header } });
  if (!res.ok) return null;
  const data = await res.json();
  if (!data?.user?.email) return null;
  const user = {
    id: data.user.id,
    email: String(data.user.email).toLowerCase(),
    name: data.user.name || '',
    access: data.access || {},
  };
  if (userCache.size > 500) userCache.clear();
  userCache.set(header, { user, expires: Date.now() + 60000 });
  return user;
}

// Unlimited minutes: {"unlimited": true} (or {"minutes": -1}) in the plan's JSON or in the
// user's personal permissions in the dashboard.
export function isUnlimited(f) {
  return f.unlimited === true || Number(f.minutes) === -1;
}

function pickFeatures(f) {
  const out = {};
  if (f.minutes !== null && f.minutes !== '' && Number.isFinite(Number(f.minutes)) && Number(f.minutes) >= 0) out.credits = Number(f.minutes);
  if (typeof f.strong === 'boolean') out.strong = f.strong;
  if (typeof f.email === 'boolean') out.email = f.email;
  if (typeof f.translate === 'boolean') out.translate = f.translate; // translating a transcript (on unless the plan says false)
  if (typeof f.diarize === 'boolean') out.diarize = f.diarize; // by speakers; without this, whoever has the accurate model has it
  if (Number.isFinite(Number(f.summary)) && f.summary !== null && f.summary !== '') out.summary = Math.max(0, Math.min(3, Math.round(Number(f.summary))));
  return out;
}

// What the user may do: their plan in the dashboard + its JSON + their personal permissions.
export function userPlan(env, user) {
  const access = user.access || {};
  // The account has no verified phone and reem.bi holds the plans back for it: no minutes, nothing to spend.
  if (access.phone_restricted) {
    return {
      plan: { key: 'phone', name: 'נדרש אימות טלפון', credits: 0, strong: false, email: false, summary: 0, diarize: false, translate: false },
      addons: { summaries: 0, files: 0 }, expiresAt: null, subscription: null,
      packs: { eligible: false, bought: 0, bonus: 0 }, affiliate: null, affiliateProgram: null, partnerOffer: null, phoneRequired: true,
    };
  }
  const id = access.plan?.id || '';
  const prefix = clientId(env) + ':';
  const key = id.startsWith(prefix) ? id.slice(prefix.length) : 'free';
  const features = access.features && typeof access.features === 'object' ? access.features : {};
  const base = PLAN_DEFAULTS[key] || (key === 'free' ? PLAN_DEFAULTS.free : PAID_DEFAULT);
  let plan = { key, name: access.plan?.name || 'ללא מנוי', ...base, ...pickFeatures(features) };
  if (plan.diarize === undefined) plan.diarize = !!plan.strong;
  if (isUnlimited(features)) plan = { ...plan, name: 'ללא הגבלה', credits: Infinity, strong: true, email: true, summary: 3, diarize: true, unlimited: true };
  // Extra-minute packs, sold by reem.bi (dashboard → Packs, {"minutes": 100}): the minutes bought
  // in total, and whether the user's plan is one the packs are for (otherwise they're frozen).
  const p = access.packs && typeof access.packs === 'object' ? access.packs : {};
  const minutes = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  // Minutes from reem.bi's partner program (dashboard → Partners): a gift for joining through a
  // partner, or a partner's reward. Unlike packs they work on every plan.
  const bonus = minutes(access.rewards?.totals?.minutes);
  // Add-ons given from the dashboard (reem.bi → Add-ons): a number of summaries / attachable files.
  const whole = v => Math.floor(minutes(v));
  const addons = { summaries: whole(access.rewards?.totals?.summaries), files: whole(access.rewards?.totals?.summary_files) };
  return {
    plan,
    addons,
    expiresAt: access.plan_expires_at ? access.plan_expires_at * 1000 : null,
    subscription: access.subscription || null,
    packs: { eligible: !!p.eligible && !plan.unlimited, bought: minutes(p.totals?.minutes), bonus },
    // The user's own partner code and link, when they are a partner.
    affiliate: access.affiliate && typeof access.affiliate === 'object' ? access.affiliate : null,
    // Came through a partner and the discount is still waiting (20 days, once): { code, type, label, partner, expires_at }.
    partnerOffer: access.partner_offer && access.partner_offer.code ? access.partner_offer : null,
    // The site's partner program while it's on: { self_join, label, reward, reward_on }.
    affiliateProgram: access.affiliate_program && typeof access.affiliate_program === 'object' ? access.affiliate_program : null,
  };
}
