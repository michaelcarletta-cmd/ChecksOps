/**
 * Public "Request demo" form on the marketing site (checksops.com#demo).
 *
 * No Cognito: visitors are not signed in. The send-transactional-email route requires an
 * identity, so the marketing form was answered 401 and fell back to the visitor's mailto client.
 *
 * Guard rails for an unauthenticated mail route:
 *   - the notice goes to a fixed recipient (support@checksops.com); the body cannot choose it;
 *   - the visitor's own address only ever receives the fixed demo-booking-invite template
 *     (the owner's Microsoft Bookings link), after the notice to support was sent;
 *   - only the demo-request template is rendered, and every field is length-bounded;
 *   - a hidden honeypot field answers success without sending;
 *   - a per-IP and per-instance rate limit (in memory, per warm Lambda instance);
 *   - no database access and no tenant data.
 */
import { parseBody, ignoredSpoof } from './data.mjs';
import { sendViaSesOrSink } from './email.mjs';
import { renderTransactionalTemplate } from './email-templates.mjs';
import { renderChecksOpsEmail } from './email-layout.mjs';
import { PLATFORM_PRIMARY_COLOR } from './email-branding.mjs';

export const DEMO_REQUEST_RECIPIENT = 'support@checksops.com';

// The owner's Microsoft Bookings page for the ChecksOps demo (owner 2026-12-08).
export const DEMO_BOOKING_URL = 'https://bookings.cloud.microsoft/bookwithme/user/68192bd0d62f4c1d9ee1bb30640a8d55@Checksops.com/meetingtype/kWfmAZTW90eAr8UdAoZsYA2?anonymous';

export const DEMO_REQUEST_LIMITS = Object.freeze({
  name: 120,
  email: 254,
  company: 160,
  role: 120,
  notes: 2000,
});

const RATE_WINDOW_MS = 60 * 60 * 1000;
const PER_IP_LIMIT = 5;
const PER_INSTANCE_LIMIT = 60;

// Simple, strict address shape: no whitespace, no angle brackets, one @, a dotted domain.
const EMAIL_RE = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]{2,}$/;

// Strip control characters (CR/LF included) from single-line fields; keep newlines in notes.
const cleanLine = (value) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
const cleanText = (value) => String(value ?? '')
  .replace(/\r\n?/g, '\n')
  .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ')
  .trim();

const requestMethod = (event) =>
  String(event?.httpMethod || event?.requestContext?.http?.method || 'POST').toUpperCase();

const sourceIp = (event) => String(
  event?.requestContext?.http?.sourceIp
  || event?.requestContext?.identity?.sourceIp
  || 'unknown',
);

export const createDemoRequestRateLimiter = ({
  now = () => Date.now(),
  perIp = PER_IP_LIMIT,
  perInstance = PER_INSTANCE_LIMIT,
  windowMs = RATE_WINDOW_MS,
} = {}) => {
  const byIp = new Map();
  let all = [];
  const prune = (list, t) => list.filter((at) => t - at < windowMs);
  return (ip) => {
    const t = now();
    all = prune(all, t);
    const mine = prune(byIp.get(ip) || [], t);
    if (mine.length >= perIp || all.length >= perInstance) {
      byIp.set(ip, mine);
      return false;
    }
    mine.push(t);
    all.push(t);
    byIp.set(ip, mine);
    return true;
  };
};

const defaultLimiter = createDemoRequestRateLimiter();

// The email the visitor gets: the owner's Bookings link (owner 2026-12-08). Fixed wording; only the
// first name comes from the form, and the shared layout escapes it.
export const renderDemoBookingInvite = ({ name = '', bookingUrl = DEMO_BOOKING_URL } = {}) => {
  const firstName = String(name || '').trim().split(/\s+/)[0] || '';
  const subject = 'Pick a time for your ChecksOps demo';
  const layout = renderChecksOpsEmail({
    title: subject,
    preview: 'Choose a day and time for your 30-minute ChecksOps demo.',
    greeting: firstName ? `Hi ${firstName},` : 'Hi there,',
    paragraphs: [
      'Thanks for requesting a ChecksOps demo. Pick a day and time that works for you using the button below.',
      'The demo is a 30-minute online meeting. You will get a calendar invite and meeting link as soon as you book.',
      'We will walk through how ChecksOps handles insurance checks from arrival to deposit in your own bank account, endorsements and mortgage loss drafts, paying homeowners, contractors and payroll without paper checks, and bookkeeping that keeps every dollar tied to the claim.',
      'If you would like us to focus on something specific, or none of the times work, just reply to this email.',
      'Talk soon,',
      'Mike Carletta, Founder, ChecksOps',
    ],
    ctaLabel: 'Choose a day and time',
    ctaUrl: bookingUrl,
    primaryColor: PLATFORM_PRIMARY_COLOR,
  });
  return { subject, ...layout };
};

export const validateDemoRequest = (body = {}) => {
  const fields = {
    name: cleanLine(body.name),
    email: cleanLine(body.email).toLowerCase(),
    company: cleanLine(body.company),
    role: cleanLine(body.role),
    notes: cleanText(body.notes ?? body.message),
  };
  if (!fields.name) return { ok: false, error: 'missing_name' };
  if (!fields.email) return { ok: false, error: 'missing_email' };
  for (const [key, max] of Object.entries(DEMO_REQUEST_LIMITS)) {
    if (fields[key].length > max) return { ok: false, error: `${key}_too_long` };
  }
  if (!EMAIL_RE.test(fields.email)) return { ok: false, error: 'invalid_email' };
  return { ok: true, fields };
};

export const handlePublicDemoRequest = async (event, deps = {}) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  if (requestMethod(event) !== 'POST') {
    return { ok: false, statusCode: 405, error: 'method_not_allowed', spoofFieldsIgnored: spoof };
  }

  // Honeypot: real visitors never see or fill this field. Answer like a success, send nothing.
  if (cleanLine(body.website || body.company_website)) {
    return { ok: true, statusCode: 200, success: true, spoofFieldsIgnored: spoof };
  }

  const checked = validateDemoRequest(body);
  if (!checked.ok) {
    return { ok: false, statusCode: 400, success: false, error: checked.error, spoofFieldsIgnored: spoof };
  }

  const allow = deps.rateLimit || defaultLimiter;
  if (!allow(sourceIp(event))) {
    return { ok: false, statusCode: 429, success: false, error: 'rate_limited', spoofFieldsIgnored: spoof };
  }

  const { fields } = checked;
  const rendered = renderTransactionalTemplate('demo-request', {
    ...fields,
    branding: { primaryColor: PLATFORM_PRIMARY_COLOR },
  });
  const mailer = deps.sendViaSesOrSink || sendViaSesOrSink;
  const send = await mailer({
    to: DEMO_REQUEST_RECIPIENT,
    subject: `${rendered.subject}: ${fields.name}${fields.company ? ` (${fields.company})` : ''}`,
    html: rendered.html,
    text: rendered.text,
    replyTo: fields.email,
  });
  const primary = send.results?.[0] || {};
  if (primary.status === 'failed') {
    return { ok: false, statusCode: 502, success: false, error: 'send_failed', spoofFieldsIgnored: spoof };
  }

  // Then the visitor gets the booking link. Its failure never fails the request: the lead
  // already reached support, so the owner can still reply by hand.
  let invited = false;
  try {
    const invite = renderDemoBookingInvite({ name: fields.name });
    const inviteSend = await mailer({
      to: fields.email,
      subject: invite.subject,
      html: invite.html,
      text: invite.text,
      replyTo: DEMO_REQUEST_RECIPIENT,
    });
    const inviteResult = inviteSend.results?.[0] || {};
    invited = inviteResult.delivery === 'ses' && inviteResult.status === 'sent';
  } catch {
    invited = false;
  }

  return {
    ok: true,
    statusCode: 200,
    success: true,
    sent: primary.delivery === 'ses' && primary.status === 'sent',
    sunk: primary.delivery !== 'ses' || primary.status === 'sunk',
    invited,
    spoofFieldsIgnored: spoof,
  };
};
