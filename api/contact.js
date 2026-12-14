// Contact / booking form → RAS Lend (lead + Inbox), with an email to Farzad as the backup.
//
// Environment (Vercel → Project → Settings → Environment Variables):
//   RAS_LEND_API_KEY   API key from RAS Lend → Settings → API keys (required for RAS Lend)
//   RAS_LEND_API_URL   optional, defaults to the production RAS Lend endpoint
//   RESEND_API_KEY     backup email through Resend (used only when RAS Lend fails)
//   LEAD_EMAIL_FROM    optional, defaults to "Website form <forms@rasai.ca>"
//   LEAD_EMAIL_TO      optional, defaults to farzad@behzadilending.ca
//
// The visitor only sees an error when both RAS Lend and the email fail.

const RAS_LEND_API_URL = 'https://ras-lend.vercel.app/api/v1/leads';
const DEFAULT_EMAIL_FROM = 'Website form <forms@rasai.ca>';
const DEFAULT_EMAIL_TO = 'farzad@behzadilending.ca';
const CONSENT_TEXT = 'I agree that Farzad Behzadi, of RTC Mortgage Brokerage, may contact me by phone, text or email about this enquiry — including by an automated assistant — and that calls may be recorded.';
// What the consent checkbox covers, in RAS Lend's terms.
const CONSENT_CHANNELS = ['CALL', 'AUTOMATED_CALL', 'SMS', 'EMAIL'];
// Keep RAS Lend (and its one retry) short so the backup email still fits in the function's time limit.
const RAS_LEND_TIMEOUT_MS = 4000;
const EMAIL_TIMEOUT_MS = 8000;

const text = (v, max) => (v == null ? '' : String(v)).trim().slice(0, max);

function readSubmission(body) {
  return {
    fullName: text(body.fullName, 200),
    email: text(body.email, 200),
    phone: text(body.phone, 40),
    message: text(body.message, 5000),
    consent: body.consent === true || body.consent === 'yes',
    consentText: text(body.consentText, 2000) || CONSENT_TEXT,
    consentAt: text(body.consentAt, 40),
    // Sent by the page once per submission, so a double click or a retry doesn't create two leads.
    submissionId: text(body.submissionId, 100).replace(/[^A-Za-z0-9_-]/g, '')
  };
}

function rasLendBody(s, { withPhone = true } = {}) {
  const typedPhone = !withPhone && s.phone ? `Phone (as typed): ${s.phone}` : '';
  const message = [s.message, typedPhone].filter(Boolean).join('\n\n');
  return {
    name: s.fullName,
    email: s.email,
    ...(withPhone && s.phone ? { phone: s.phone } : {}),
    ...(message ? { message } : {}),
    source: 'WEBSITE',
    ...(s.submissionId ? { externalId: `site-${s.submissionId}` } : {}),
    consents: s.consent ? CONSENT_CHANNELS.map((channel) => ({ channel, text: s.consentText, source: 'website:/#contact' })) : []
  };
}

async function postJson(fetchImpl, url, headers, body, timeoutMs) {
  return fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
}

/** true when RAS Lend accepted the lead (202) or already had it (200). */
async function sendToRasLend(s, env, fetchImpl) {
  if (!env.RAS_LEND_API_KEY) return { ok: false, reason: 'RAS_LEND_API_KEY is not set' };
  const url = env.RAS_LEND_API_URL || RAS_LEND_API_URL;
  const headers = { Authorization: `Bearer ${env.RAS_LEND_API_KEY}` };
  let res = await postJson(fetchImpl, url, headers, rasLendBody(s), RAS_LEND_TIMEOUT_MS);
  if (res.status === 422 && s.phone) {
    // A phone RAS Lend can't read (e.g. a typo) shouldn't lose the lead: send it without, and keep it in the message.
    const issues = ((await res.json().catch(() => ({}))).issues || []).map((i) => i.path);
    if (issues.includes('phone')) res = await postJson(fetchImpl, url, headers, rasLendBody(s, { withPhone: false }), RAS_LEND_TIMEOUT_MS);
  }
  return res.ok ? { ok: true } : { ok: false, reason: `RAS Lend responded with status ${res.status}` };
}

const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function sendEmail(s, env, fetchImpl) {
  if (!env.RESEND_API_KEY) return { ok: false, reason: 'RESEND_API_KEY is not set' };
  const rows = [
    ['Name', s.fullName],
    ['Email', s.email],
    ['Phone', s.phone || '—'],
    ['Message', s.message || '—'],
    ['Consent', s.consent ? `Yes (${s.consentAt || 'time not sent'})` : 'No']
  ];
  const res = await postJson(fetchImpl, 'https://api.resend.com/emails', { Authorization: `Bearer ${env.RESEND_API_KEY}` }, {
    from: env.LEAD_EMAIL_FROM || DEFAULT_EMAIL_FROM,
    to: [env.LEAD_EMAIL_TO || DEFAULT_EMAIL_TO],
    reply_to: s.email,
    subject: `New website enquiry: ${s.fullName}`,
    text: `${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nThis lead may not be in RAS Lend yet: the website couldn't reach it.`,
    html: `<table>${rows.map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;vertical-align:top"><b>${k}</b></td><td style="white-space:pre-wrap">${escapeHtml(v)}</td></tr>`).join('')}</table><p style="color:#666">This lead may not be in RAS Lend yet: the website couldn't reach it.</p>`
  }, EMAIL_TIMEOUT_MS);
  return res.ok ? { ok: true } : { ok: false, reason: `Resend responded with status ${res.status}` };
}

async function attempt(fn) {
  try {
    return await fn();
  } catch (err) {
    return { ok: false, reason: err && err.message ? err.message : String(err) };
  }
}

function createHandler({ env = process.env, fetchImpl = fetch } = {}) {
  return async function handler(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const s = readSubmission(req.body || {});
    if (!s.fullName || !s.email) {
      return res.status(400).json({ error: 'Full name and email are required.' });
    }
    if (!s.consent) {
      return res.status(400).json({ error: 'Consent to be contacted is required.' });
    }

    const lend = await attempt(() => sendToRasLend(s, env, fetchImpl));
    if (lend.ok) return res.status(200).json({ success: true });
    console.error('Contact form: RAS Lend failed:', lend.reason);

    const mail = await attempt(() => sendEmail(s, env, fetchImpl));
    if (mail.ok) return res.status(200).json({ success: true });
    console.error('Contact form: backup email failed:', mail.reason);

    return res.status(502).json({ error: 'Something went wrong. Please try again or contact us directly.' });
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
