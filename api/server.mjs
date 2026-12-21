// Quote-request endpoint for trailertoad.com.
// nginx proxies POST /api/quote here; we email the request to Trailer Toad through Amazon SES
// and send the customer a short confirmation. The confirmation never repeats what the visitor typed
// (beyond their first name), so the form can't be used to send our email with someone else's text in it.
//
// Environment (set in Dokploy, never in the repo):
//   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION   SES credentials (IAM user limited to ses:SendEmail)
//   QUOTE_TO      where requests go          (default trailertoad1@yahoo.com)
//   QUOTE_FROM    verified SES sender         (default quotes@trailertoad.com)
//   SES_DRY_RUN=1 log emails instead of sending them (local testing)
//   TURNSTILE_SITE_KEY    Cloudflare Turnstile site key (public; sent to the browser via GET /api/config)
//   TURNSTILE_SECRET_KEY  Cloudflare Turnstile secret key (private; used to verify tokens)
//                         Leave both unset to turn the check off (local testing only).
//   TURNSTILE_HOSTNAMES   optional, comma separated hostnames a token may come from
//                         (default trailertoad.com,www.trailertoad.com)
import http from 'node:http';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';

const PORT = +process.env.PORT || 3000;
const TO = process.env.QUOTE_TO || 'trailertoad1@yahoo.com';
const FROM = process.env.QUOTE_FROM || 'quotes@trailertoad.com';
const DRY_RUN = process.env.SES_DRY_RUN === '1';
const ses = DRY_RUN ? null : new SESv2Client({ region: process.env.AWS_REGION || 'us-east-2' });
const TURNSTILE_SITE_KEY = process.env.TURNSTILE_SITE_KEY || '';
const TURNSTILE_SECRET_KEY = process.env.TURNSTILE_SECRET_KEY || '';
const TURNSTILE_ON = Boolean(TURNSTILE_SITE_KEY && TURNSTILE_SECRET_KEY);
const TURNSTILE_ACTION = 'quote'; // must match the action site.js renders the widget with
const TURNSTILE_HOSTNAMES = (process.env.TURNSTILE_HOSTNAMES || 'trailertoad.com,www.trailertoad.com')
  .split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
if (!TURNSTILE_ON) console.warn('Turnstile is OFF: set TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY to enable it.');

// ---- small helpers
const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i;
// links: http(s)://..., www.example..., or a bare domain like example.com/path
// (each pattern consumes the whole link, so https://www.example.com/x counts once)
const LINK_RE = /(?:\bhttps?:\/\/|\bwww\.)\S+|\b[a-z0-9-]+\.(?:com|net|org|info|biz|ru|xyz|top|io|co|us|ca)\/\S*/gi;
const MAX_LINKS = 2;
const countLinks = s => (s.match(LINK_RE) || []).length;
const clean = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
const oneLine = (v, max) => clean(v, max).replace(/\s+/g, ' ');
const send = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

// ---- rate limit: 5 requests per IP per 10 minutes (in memory; one container is plenty here)
const WINDOW = 10 * 60 * 1000, LIMIT = 5, hits = new Map();
const limited = ip => {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < WINDOW);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > LIMIT;
};
setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of hits) if (list.every(t => now - t >= WINDOW)) hits.delete(ip);
}, WINDOW).unref();

// ---- validation: returns { data } or { error }
function validate(b) {
  const d = {
    name: oneLine(b.name, 100),
    email: oneLine(b.email, 200),
    phone: oneLine(b.phone, 40),
    tow: oneLine(b.tow, 60),
    weight: oneLine(b.weight, 40),
    zip: oneLine(b.zip, 20),
    addr: oneLine(b.addr, 40),
    message: clean(b.message, 4000),
  };
  if (!d.name) return { error: 'Please add your name.', field: 'name' };
  if (!d.email && !d.phone) return { error: 'Please add an email or phone number so we can reach you.', field: 'email' };
  if (d.email && !EMAIL_RE.test(d.email)) return { error: 'That email address doesn’t look right.', field: 'email' };
  if (!d.message) return { error: 'Please add a short note about what you tow.', field: 'message' };
  // real names never contain links; spam often puts one there
  if (countLinks(d.name)) return { error: 'Please enter just your name.', field: 'name' };
  if (countLinks(d.message) > MAX_LINKS) {
    return { error: `Please include no more than ${MAX_LINKS} links in your message.`, field: 'message' };
  }
  return { data: d };
}

const requestText = d => [
  `Name: ${d.name}`,
  `Email: ${d.email || '(not given)'}`,
  `Phone: ${d.phone || '(not given)'}`,
  `Tow vehicle: ${d.tow || '(not given)'}`,
  `Trailer weight: ${d.weight || '(not given)'}`,
  `Delivery ZIP/postal code: ${d.zip || '(not given)'}`,
  `Address type: ${d.addr || '(not given)'}`,
  '',
  d.message,
  '',
  '--',
  d.email ? 'Reply to this email to answer the customer directly.' : 'No email given. Call or text the customer.',
].join('\n');

const confirmText = d => [
  `Hi ${d.name.split(' ')[0]},`,
  '',
  'Thanks for reaching out to Trailer Toad. We got your request and will get back to you with answers and a freight quote.',
  '',
  'If you’d rather talk now, call or text (319) 404-7001.',
  '',
  'Didn’t send this? Someone may have entered your address by mistake. You can ignore this email.',
  '',
  'Trailer Toad',
  'https://trailertoad.com',
].join('\n');

// ---- Cloudflare Turnstile: true when the token is valid. Tokens are single use and expire after 5 minutes.
async function verifyTurnstile(token, ip) {
  if (!TURNSTILE_ON) return true;
  if (!token || typeof token !== 'string' || token.length > 2048) return false;
  const form = new URLSearchParams({ secret: TURNSTILE_SECRET_KEY, response: token });
  if (ip) form.set('remoteip', ip);
  const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(8000),
  });
  const out = await r.json();
  if (out.success !== true) {
    console.warn('Turnstile rejected:', (out['error-codes'] || []).join(', ') || 'no reason given');
    return false;
  }
  // a valid token must also come from this form on our own site
  if (out.action !== TURNSTILE_ACTION) {
    console.warn(`Turnstile rejected: action "${out.action}" is not "${TURNSTILE_ACTION}"`);
    return false;
  }
  if (!TURNSTILE_HOSTNAMES.includes(String(out.hostname).toLowerCase())) {
    console.warn(`Turnstile rejected: hostname "${out.hostname}" is not in TURNSTILE_HOSTNAMES`);
    return false;
  }
  return true;
}

async function sendEmail({ to, replyTo, subject, text }) {
  if (DRY_RUN) {
    console.log(`[dry run] to=${to} replyTo=${replyTo || '-'} subject=${subject}\n${text}\n`);
    return;
  }
  await ses.send(new SendEmailCommand({
    FromEmailAddress: `Trailer Toad <${FROM}>`,
    Destination: { ToAddresses: [to] },
    ReplyToAddresses: replyTo ? [replyTo] : undefined,
    Content: { Simple: {
      Subject: { Data: subject, Charset: 'UTF-8' },
      Body: { Text: { Data: text, Charset: 'UTF-8' } },
    } },
  }));
}

// ---- server
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') return send(res, 200, { ok: true });
  if (req.url === '/api/config') return send(res, 200, { turnstileSiteKey: TURNSTILE_ON ? TURNSTILE_SITE_KEY : null });
  if (req.url !== '/api/quote') return send(res, 404, { error: 'Not found' });
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
  if (!String(req.headers['content-type']).startsWith('application/json')) return send(res, 415, { error: 'Send JSON' });

  let raw = '';
  req.setEncoding('utf8');
  req.on('data', chunk => {
    raw += chunk;
    if (raw.length > 16_000) { send(res, 413, { error: 'Request too large' }); req.destroy(); }
  });
  req.on('end', async () => {
    if (res.headersSent) return;
    let body;
    try { body = JSON.parse(raw); } catch { return send(res, 400, { error: 'Bad request' }); }

    // bots: the hidden "company" field is filled, or the form was sent within 3 seconds of loading
    if (body.company || (Number(body.elapsed) || 0) < 3000) return send(res, 200, { ok: true });

    // behind Cloudflare, CF-Connecting-IP is the visitor; X-Forwarded-For can be padded by the client
    const ip = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
    if (limited(ip)) return send(res, 429, { error: 'Too many requests. Please call or text (319) 404-7001.' });

    const { data: d, error, field } = validate(body);
    if (error) return send(res, 400, { error, field });

    try {
      if (!(await verifyTurnstile(body.turnstile, ip))) {
        return send(res, 403, { error: 'The security check didn’t pass. Please try again, or call or text (319) 404-7001.' });
      }
    } catch (err) {
      console.error('Turnstile verify failed:', err.name, err.message);
      return send(res, 502, { error: 'We couldn’t send your request.' });
    }

    try {
      await sendEmail({
        to: TO,
        replyTo: d.email,
        subject: `Quote request from ${d.name}${d.tow ? ` (${d.tow})` : ''}`,
        text: requestText(d),
      });
    } catch (err) {
      console.error('SES send failed:', err.name, err.message);
      return send(res, 502, { error: 'We couldn’t send your request.' });
    }
    // the request is in; a failed confirmation shouldn't turn into an error for the customer
    if (d.email) {
      sendEmail({ to: d.email, subject: 'We got your Trailer Toad request', text: confirmText(d) })
        .catch(err => console.error('Confirmation email failed:', err.name, err.message));
    }
    console.log(`Quote request sent: ${d.name}`);
    send(res, 200, { ok: true });
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`trailertoad-api on 127.0.0.1:${PORT}${DRY_RUN ? ' (dry run)' : ''}`));
