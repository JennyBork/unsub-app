const express = require('express');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const path = require('path');
const { google } = require('googleapis');
const app = express();
const PORT = process.env.PORT || 3000;

// Render sits behind a proxy. This line is REQUIRED for secure cookies and real visitor IPs.
app.set('trust proxy', 1);
app.disable('x-powered-by'); // don't advertise "Express" to scanners

// ============================================
// ENVIRONMENT VARIABLES (Read from Render Dashboard)
// ============================================
const GMAIL_CLIENT_ID = process.env.GMAIL_CLIENT_ID;
const GMAIL_CLIENT_SECRET = process.env.GMAIL_CLIENT_SECRET;
const GMAIL_REDIRECT_URI = process.env.GMAIL_REDIRECT_URI || 'https://unsub-app-w0c7.onrender.com/auth/google/callback';

const AZURE_CLIENT_ID = process.env.AZURE_CLIENT_ID;
const AZURE_CLIENT_SECRET = process.env.AZURE_CLIENT_SECRET;
const AZURE_TENANT_ID = process.env.AZURE_TENANT_ID;

// The one public address the app should be used on (taken from the Google return address),
// e.g. https://app.appunsub.com. Logins only work on one address, because the login
// cookie belongs to the address that set it.
const APP_ORIGIN = new URL(GMAIL_REDIRECT_URI).origin;
const APP_HOST = new URL(GMAIL_REDIRECT_URI).hostname.toLowerCase();

// STRIPE (set these on Render → Environment)
// STRIPE_SECRET_KEY  = your sk_live_... key (REQUIRED – without it nobody gets in)
// STRIPE_PRICE_ID    = price_... for the $1.99/month plan (optional – if blank,
//                      the server finds it from your payment link below)
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const STRIPE_PRICE_ID = process.env.STRIPE_PRICE_ID;
const STRIPE_PAYMENT_LINK = 'https://buy.stripe.com/00waEQeX27xscBscVTfAc04';

// ACCESS CODES (set on Render → Environment as ACCESS_CODES, comma-separated)
// Anyone who enters one in the app gets full access without paying – used for
// Google's reviewers and complimentary access. Change or remove them anytime.
const ACCESS_CODES = (process.env.ACCESS_CODES || '')
    .split(',').map(c => c.trim().toUpperCase()).filter(Boolean);

function accessCodeMatches(input) {
    const given = Buffer.from(String(input || '').trim().toUpperCase());
    return ACCESS_CODES.some(code => {
        const real = Buffer.from(code);
        return given.length === real.length && crypto.timingSafeEqual(given, real);
    });
}

// ============================================
// SECURITY HEADERS (sent with every response – the security scan checks these)
// ============================================
app.use((req, res, next) => {
    res.set({
        'Content-Security-Policy': [
            "default-src 'self'",
            "script-src 'self'",                 // no inline scripts allowed
            "style-src 'self' 'unsafe-inline'",  // page styles are written inline
            "img-src 'self' data:",
            "connect-src 'self'",
            "font-src 'self'",
            "object-src 'none'",
            "base-uri 'self'",
            "form-action 'self'",
            "frame-ancestors 'none'",
            'upgrade-insecure-requests'
        ].join('; '),
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cache-Control': 'no-store, no-cache, must-revalidate, private'
    });
    next();
});

// The onrender.com address is a second copy of the app. Send visitors to the real one,
// so logins, cookies and the security scan all use a single address.
app.use((req, res, next) => {
    const host = (req.hostname || '').toLowerCase();
    if (host.endsWith('.onrender.com') && host !== APP_HOST && req.path !== '/health') {
        return res.redirect(301, APP_ORIGIN + req.originalUrl);
    }
    next();
});

// Middleware (small size limits: the app only ever sends short requests)
app.use(express.json({ limit: '50kb' }));

// SECURITY: never let the public download your server code or package files
app.use((req, res, next) => {
    let p = req.path;
    try { p = decodeURIComponent(req.path); } catch (e) { /* ignore */ }
    if (/^\/(server\.js|package(-lock)?\.json|node_modules|\.git|\.env)/i.test(p)) {
        return res.status(404).send('Not found');
    }
    next();
});

// ============================================
// RATE LIMITS (stop bots hammering sign-in and the API)
// ============================================
function rateLimit(maxPerMinute) {
    const hits = new Map();
    setInterval(() => hits.clear(), 60 * 1000).unref();
    return (req, res, next) => {
        const key = req.ip || 'unknown';
        const count = (hits.get(key) || 0) + 1;
        hits.set(key, count);
        if (count > maxPerMinute) {
            res.set('Retry-After', '60');
            return res.status(429).json({ success: false, message: 'Too many requests. Please wait a minute and try again.' });
        }
        next();
    };
}
app.use('/auth', rateLimit(20));
app.use('/api', rateLimit(60));

// ============================================
// PUBLIC PAGES (only these files are ever served – nothing else in the folder)
// ============================================
const sendPage = (file) => (req, res) => res.sendFile(path.join(__dirname, file));

// HOMEPAGE: appunsub.com (and www.) show the marketing homepage; app.appunsub.com shows the app
app.get(['/', '/index.html'], (req, res) => {
    const host = (req.hostname || '').toLowerCase();
    if (host === 'appunsub.com' || host === 'www.appunsub.com') {
        return res.sendFile(path.join(__dirname, 'home.html'));
    }
    res.sendFile(path.join(__dirname, 'index.html'));
});
app.get('/app.js', sendPage('app.js'));
app.get('/privacy.html', sendPage('privacy.html'));
app.get('/terms.html', sendPage('terms.html'));
app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /api/\nDisallow: /auth/\n'));

// ============================================
// LOGIN COOKIE
// The browser holds only a long random ID in a cookie that page scripts can't read
// (HttpOnly), that is only sent over HTTPS (Secure) and not sent by other sites (SameSite).
// The Google login itself stays in server memory.
// ============================================
const SESSION_COOKIE = '__Host-unsub_sid';
const STATE_COOKIE = '__Host-unsub_state';
const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

function readCookie(req, name) {
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
        const i = part.indexOf('=');
        if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
    }
    return null;
}

const cookieOptions = (maxAge) => ({ httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge });

// The signed-in customer for this request, or null
function getUserSession(req) {
    const sid = readCookie(req, SESSION_COOKIE);
    if (!sid || !/^sess_[a-f0-9]{64}$/.test(sid)) return null;
    const found = activeSessions[sid];
    if (!found) return null;
    if (Date.now() - found.createdAt > SESSION_MAX_AGE) { delete activeSessions[sid]; return null; }
    return found;
}

// Block other websites from making a signed-in visitor's browser call our API.
// Every real request from the app comes from our own address and sends JSON.
app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const origin = req.headers.origin;
    const expected = `${req.protocol}://${req.get('host')}`;
    if (origin && origin !== expected) {
        return res.status(403).json({ success: false, message: 'Request blocked.' });
    }
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
        return res.status(415).json({ success: false, message: 'Unsupported request.' });
    }
    next();
});

// ============================================
// HELPERS
// ============================================

// A NEW Google client for every request, so one customer's login can never
// overwrite another customer's login.
function makeOAuthClient() {
    return new google.auth.OAuth2(
        GMAIL_CLIENT_ID,
        GMAIL_CLIENT_SECRET,
        GMAIL_REDIRECT_URI
    );
}

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Which emails the app works on: Promotions + Updates tabs, only with an unsubscribe link.
// Used for BOTH the scan and the zap, so zapping never touches a sender's receipts etc.
const MAILING_LIST_QUERY = '{category:promotions category:updates} unsubscribe';
const MAX_SCAN = 500; // how many recent emails to scan

// Store active sessions
const activeSessions = {};

// ============================================
// STRIPE HELPERS (uses Stripe's web API directly – no extra package needed)
// ============================================

async function stripeRequest(method, path, params) {
    if (!STRIPE_SECRET_KEY) throw new Error('STRIPE_SECRET_KEY is not set on the server');
    const query = new URLSearchParams(params || {}).toString();
    const isGet = method === 'GET';
    const res = await fetch('https://api.stripe.com/v1' + path + (isGet && query ? '?' + query : ''), {
        method,
        headers: {
            Authorization: 'Bearer ' + STRIPE_SECRET_KEY,
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: isGet ? undefined : query
    });
    const data = await res.json();
    if (!res.ok) throw new Error((data.error && data.error.message) || 'Stripe request failed');
    return data;
}

// Find the $1.99 price: from STRIPE_PRICE_ID, or by looking up the payment link
let cachedPriceId = STRIPE_PRICE_ID || null;
async function getPriceId() {
    if (cachedPriceId) return cachedPriceId;
    let startingAfter;
    for (let page = 0; page < 5; page++) {
        const params = { limit: 100 };
        if (startingAfter) params.starting_after = startingAfter;
        const links = await stripeRequest('GET', '/payment_links', params);
        const match = links.data.find(l => l.url === STRIPE_PAYMENT_LINK);
        if (match) {
            const items = await stripeRequest('GET', `/payment_links/${match.id}/line_items`, { limit: 1 });
            cachedPriceId = items.data[0].price.id;
            console.log(`💳 Using Stripe price ${cachedPriceId} (from payment link)`);
            return cachedPriceId;
        }
        if (!links.has_more || links.data.length === 0) break;
        startingAfter = links.data[links.data.length - 1].id;
    }
    throw new Error('Could not find the Stripe price. Set STRIPE_PRICE_ID on Render.');
}

// Does this email address have an active subscription in Stripe?
async function findSubscription(email) {
    const variants = [...new Set([email, email.toLowerCase()])];
    let anyCustomerId = null;
    for (const address of variants) {
        const customers = await stripeRequest('GET', '/customers', { email: address, limit: 10 });
        for (const customer of customers.data) {
            anyCustomerId = anyCustomerId || customer.id;
            const subs = await stripeRequest('GET', '/subscriptions', { customer: customer.id, status: 'all', limit: 10 });
            if (subs.data.some(s => s.status === 'active' || s.status === 'trialing')) {
                return { paid: true, customerId: customer.id };
            }
        }
    }
    return { paid: false, customerId: anyCustomerId };
}

// Checks payment for a session. A "paid" answer is remembered for 10 minutes;
// an "unpaid" answer is re-checked every time, so access opens right after paying.
async function isPaid(userSession) {
    if (userSession.paid && Date.now() - userSession.paidCheckedAt < 10 * 60 * 1000) return true;
    const result = await findSubscription(userSession.email);
    userSession.paid = result.paid;
    userSession.paidCheckedAt = Date.now();
    userSession.stripeCustomerId = result.customerId;
    return result.paid;
}

// Sends the right "you must pay" or "couldn't check" reply. Returns true if the user may continue.
async function requirePaid(userSession, res) {
    if (userSession.compAccess) return true; // unlocked with an access code
    try {
        if (await isPaid(userSession)) return true;
        res.status(402).json({
            success: false,
            needsPayment: true,
            email: userSession.email,
            message: 'An active Unsub subscription is required.'
        });
    } catch (err) {
        // Fail CLOSED: if we can't confirm payment, we don't give access
        console.error('Payment check failed:', err.message);
        res.status(503).json({
            success: false,
            message: 'We could not verify your subscription right now. Please try again in a minute.'
        });
    }
    return false;
}

// Where Stripe sends people back to. Always our own address – never taken from the
// request, so nobody can trick Stripe into returning customers to another site.
// eslint-disable-next-line no-unused-vars
function siteUrl(req) {
    return APP_ORIGIN;
}

// Remove sessions older than 7 days (once an hour)
setInterval(() => {
    const cutoff = Date.now() - SESSION_MAX_AGE;
    for (const id of Object.keys(activeSessions)) {
        if (activeSessions[id].createdAt < cutoff) delete activeSessions[id];
    }
}, 60 * 60 * 1000);

// ============================================
// ONE-CLICK UNSUBSCRIBE (the standard Gmail's own Unsubscribe button uses)
// ============================================

// Pull the https link out of a List-Unsubscribe header, e.g.
// "<mailto:u@x.com>, <https://x.com/unsub?id=1>"  ->  "https://x.com/unsub?id=1"
function getUnsubscribeUrl(listUnsubscribeHeader) {
    const parts = String(listUnsubscribeHeader || '').match(/<[^>]+>/g) || [];
    for (const part of parts) {
        const url = part.slice(1, -1).trim();
        if (/^https:\/\//i.test(url)) return url;
    }
    return null;
}

// True when the email supports one-click unsubscribe
function supportsOneClick(headers) {
    const get = (name) => (headers.find(h => h.name.toLowerCase() === name.toLowerCase()) || {}).value || '';
    return !!getUnsubscribeUrl(get('List-Unsubscribe')) &&
        /List-Unsubscribe\s*=\s*One-Click/i.test(get('List-Unsubscribe-Post'));
}

// SAFETY: never let an email's link make our server contact private/internal addresses
function isPrivateAddress(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127) || a >= 224;
    }
    const v6 = ip.toLowerCase();
    if (v6.startsWith('::ffff:')) return isPrivateAddress(v6.slice(7));
    return v6 === '::' || v6 === '::1' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80');
}

async function isSafePublicUrl(rawUrl) {
    let url;
    try { url = new URL(rawUrl); } catch (e) { return false; }
    if (url.protocol !== 'https:' || url.username || url.password) return false;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
    if (net.isIP(host)) return !isPrivateAddress(host);
    try {
        const addresses = await dns.lookup(host, { all: true });
        return addresses.length > 0 && addresses.every(a => !isPrivateAddress(a.address));
    } catch (e) {
        return false;
    }
}

// Look at a sender's newest emails for a one-click link and use it.
// Returns { supported, unsubscribed }
async function unsubscribeFromSender(gmail, messageIds) {
    for (const id of messageIds.slice(0, 5)) {
        let headers;
        try {
            const msg = await gmail.users.messages.get({
                userId: 'me', id, format: 'metadata',
                metadataHeaders: ['List-Unsubscribe', 'List-Unsubscribe-Post']
            });
            headers = msg.data.payload.headers || [];
        } catch (e) {
            continue;
        }
        if (!supportsOneClick(headers)) continue;

        const url = getUnsubscribeUrl(headers.find(h => h.name.toLowerCase() === 'list-unsubscribe').value);
        if (!(await isSafePublicUrl(url))) return { supported: false, unsubscribed: false };

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Unsub/1.0 (+https://appunsub.com)' },
                body: 'List-Unsubscribe=One-Click',
                redirect: 'manual',              // don't follow redirects to unknown places
                signal: AbortSignal.timeout(8000)
            });
            return { supported: true, unsubscribed: response.status < 400 };
        } catch (e) {
            console.error('Unsubscribe request failed:', e.message);
            return { supported: true, unsubscribed: false };
        }
    }
    return { supported: false, unsubscribed: false };
}

// ============================================
// GMAIL OAUTH FLOW
// ============================================

app.get('/auth/gmail', (req, res) => {
    // Start the login on the same address Google will return to, so the cookies match
    const host = (req.hostname || '').toLowerCase();
    if (host !== APP_HOST) return res.redirect(APP_ORIGIN + '/auth/gmail');

    // "state" is a one-time random value checked when Google sends the customer back.
    // It stops another site from slipping its own Google login into a customer's browser.
    const state = crypto.randomBytes(24).toString('hex');
    res.cookie(STATE_COOKIE, state, cookieOptions(10 * 60 * 1000));

    const client = makeOAuthClient();
    const authUrl = client.generateAuthUrl({
        access_type: 'offline',
        // gmail.modify alone covers reading sender/subject AND moving to Trash
        // (Google requires the narrowest permission the app needs)
        scope: [
            'https://www.googleapis.com/auth/gmail.modify'
        ],
        prompt: 'consent',
        state
    });
    res.redirect(authUrl);
});

// Simple page for a sign-in problem (never shows technical error details)
function authProblemPage(res, title, message) {
    res.status(400).send(`
        <html>
            <head><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Unsub</title></head>
            <body style="font-family: system-ui; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #f4f7f6;">
                <div style="text-align: center; background: white; padding: 40px; border-radius: 20px; box-shadow: 0 4px 20px rgba(0,0,0,0.1); max-width: 400px;">
                    <h2 style="color: #ef4444; margin-bottom: 10px;">${escapeHtml(title)}</h2>
                    <p style="color: #64748b; margin-bottom: 20px;">${escapeHtml(message)}</p>
                    <a href="/" style="display:inline-block; background:#2c3e50; color:#fff; padding:12px 20px; border-radius:10px; text-decoration:none; font-weight:700;">Back to Unsub</a>
                </div>
            </body>
        </html>
    `);
}

app.get('/auth/google/callback', async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const expectedState = readCookie(req, STATE_COOKIE);
    res.clearCookie(STATE_COOKIE, { path: '/', secure: true, httpOnly: true, sameSite: 'lax' });

    if (!code) {
        return authProblemPage(res, '❌ Authentication Failed', "Gmail access wasn't approved.");
    }

    // The state must match the one we set when this browser started the login
    const stateOk = expectedState && state.length === expectedState.length &&
        crypto.timingSafeEqual(Buffer.from(state), Buffer.from(expectedState));
    if (!stateOk) {
        return authProblemPage(res, '❌ Sign-in expired', 'Please start the Gmail connection again from the app.');
    }

    try {
        const client = makeOAuthClient();
        const { tokens } = await client.getToken(code);

        // Google lets people untick permissions on the approval screen. Without
        // gmail.modify the app can't work, so explain instead of failing later.
        if (!String(tokens.scope || '').includes('https://www.googleapis.com/auth/gmail.modify')) {
            client.revokeToken(tokens.access_token).catch(() => {});
            return authProblemPage(res, 'Permission needed',
                'Unsub needs the Gmail permission to list mailing-list senders and move their emails to Trash. Please connect again and leave that box ticked.');
        }
        client.setCredentials(tokens);

        const gmail = google.gmail({ version: 'v1', auth: client });
        const profile = await gmail.users.getProfile({ userId: 'me' });
        const email = profile.data.emailAddress;

        // A brand-new login ID every time someone signs in
        const sessionId = 'sess_' + crypto.randomBytes(32).toString('hex');
        activeSessions[sessionId] = {
            provider: 'gmail',
            email: email,
            tokens: tokens,
            createdAt: Date.now()
        };
        res.cookie(SESSION_COOKIE, sessionId, cookieOptions(SESSION_MAX_AGE));

        console.log('✅ New Gmail connection');
        res.redirect('/?connected=1');
    } catch (error) {
        console.error('OAuth Error:', error.message);
        authProblemPage(res, '❌ Connection Failed', 'We could not connect to Gmail. Please try again.');
    }
});

// ============================================
// FETCH PROMOTIONAL EMAILS FROM USER'S INBOX
// ============================================

app.post('/api/connect', async (req, res) => {
    const userSession = getUserSession(req);

    if (!userSession) {
        return res.status(401).json({
            success: false,
            message: 'Not authenticated. Please connect your email first.'
        });
    }

    // PAYWALL: no inbox access until Stripe confirms an active subscription
    if (!(await requirePaid(userSession, res))) return;

    try {
        if (userSession.provider === 'gmail') {
            // Each user gets their OWN client with THEIR OWN tokens
            const client = makeOAuthClient();
            client.setCredentials(userSession.tokens);
            const gmail = google.gmail({ version: 'v1', auth: client });

            // Find mailing-list emails: Promotions + Updates tabs, but ONLY ones
            // that contain an unsubscribe link (skips receipts, bank alerts, etc.)
            const ids = [];
            let pageToken;
            do {
                const page = await gmail.users.messages.list({
                    userId: 'me',
                    q: MAILING_LIST_QUERY,
                    maxResults: 500,
                    pageToken: pageToken
                });
                (page.data.messages || []).forEach(m => ids.push(m.id));
                pageToken = page.data.nextPageToken;
            } while (pageToken && ids.length < MAX_SCAN);
            ids.length = Math.min(ids.length, MAX_SCAN);

            if (ids.length === 0) {
                return res.json({
                    success: true,
                    messages: [],
                    email: userSession.email
                });
            }

            // Fetch sender + subject for each email, 20 at a time (stays under Gmail's speed limits)
            const fetchOne = async (id, retry = true) => {
                try {
                    const details = await gmail.users.messages.get({
                        userId: 'me',
                        id: id,
                        format: 'metadata',
                        metadataHeaders: ['From', 'Subject', 'List-Unsubscribe', 'List-Unsubscribe-Post']
                    });

                    const headers = details.data.payload.headers || [];
                    const from = headers.find(h => h.name === 'From')?.value || '';
                    const subject = headers.find(h => h.name === 'Subject')?.value || 'No Subject';
                    const labels = details.data.labelIds || [];

                    // Parse "Name <email@domain.com>" format
                    const emailMatch = from.match(/<(.+?)>/);
                    const senderEmail = (emailMatch ? emailMatch[1] : from).trim();
                    const senderName = from.split('<')[0].trim().replace(/"/g, '') || senderEmail;

                    return {
                        id: id,
                        name: senderName,
                        email: senderEmail,
                        subject: subject,
                        category: labels.includes('CATEGORY_UPDATES') ? 'Updates' : 'Promotions',
                        oneClick: supportsOneClick(headers)
                    };
                } catch (err) {
                    const code = err.code || (err.response && err.response.status);
                    if (retry && (code === 429 || code === 403)) {
                        await new Promise(r => setTimeout(r, 1500));
                        return fetchOne(id, false);
                    }
                    console.error('Error fetching message details:', err.message);
                    return null;
                }
            };

            const messages = [];
            for (let i = 0; i < ids.length; i += 20) {
                const chunk = await Promise.all(ids.slice(i, i + 20).map(id => fetchOne(id)));
                messages.push(...chunk);
            }

            // Filter out any null results
            const validMessages = messages.filter(m => m !== null);

            console.log(`📧 Loaded ${validMessages.length} mailing-list emails`);

            res.json({
                success: true,
                messages: validMessages,
                email: userSession.email
            });
        } else {
            res.status(400).json({
                success: false,
                message: 'Provider not supported yet. Currently only Gmail is available.'
            });
        }
    } catch (error) {
        console.error('Fetch Error:', error.message);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch emails. Please try again.'
        });
    }
});

// ============================================
// UNSUBSCRIBE/ZAP SENDERS
// ============================================

app.post('/api/zap', async (req, res) => {
    const { senders } = req.body;
    const userSession = getUserSession(req);

    if (!userSession) {
        return res.status(401).json({
            success: false,
            message: 'Not authenticated'
        });
    }

    // PAYWALL: no zapping until Stripe confirms an active subscription
    if (!(await requirePaid(userSession, res))) return;

    try {
        if (userSession.provider !== 'gmail') {
            return res.status(400).json({
                success: false,
                message: 'Provider not supported yet. Currently only Gmail is available.'
            });
        }

        if (!Array.isArray(senders) || senders.length === 0 || senders.length > 200) {
            return res.status(400).json({
                success: false,
                message: 'Please select between 1 and 200 senders.'
            });
        }

        const client = makeOAuthClient();
        client.setCredentials(userSession.tokens);
        const gmail = google.gmail({ version: 'v1', auth: client });

        // Gmail sometimes says "slow down" (429) or has a brief hiccup (5xx).
        // Wait and try again a couple of times before giving up.
        const withRetry = async (call) => {
            for (let attempt = 0; ; attempt++) {
                try {
                    return await call();
                } catch (err) {
                    const code = err.code || (err.response && err.response.status);
                    const retryable = code === 429 || code === 403 || (code >= 500 && code < 600);
                    if (!retryable || attempt >= 2) throw err;
                    await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
                }
            }
        };

        // Zap one sender: unsubscribe (if they support one-click), then move their emails to Trash
        const zapSenderOnce = async (sender) => {
            // Find EVERY mailing-list email from this sender (newest first)
            const ids = [];
            let pageToken;
            do {
                const page = await withRetry(() => gmail.users.messages.list({
                    userId: 'me',
                    q: `from:${sender} ${MAILING_LIST_QUERY}`,
                    maxResults: 500,
                    pageToken: pageToken
                }));
                (page.data.messages || []).forEach(m => ids.push(m.id));
                pageToken = page.data.nextPageToken;
            } while (pageToken && ids.length < 5000);

            const unsub = ids.length ? await unsubscribeFromSender(gmail, ids) : { supported: false, unsubscribed: false };

            // Move them to Trash (recoverable for 30 days), 1000 at a time
            for (let i = 0; i < ids.length; i += 1000) {
                await withRetry(() => gmail.users.messages.batchModify({
                    userId: 'me',
                    requestBody: {
                        ids: ids.slice(i, i + 1000),
                        addLabelIds: ['TRASH'],
                        removeLabelIds: ['INBOX']
                    }
                }));
            }

            return { sender, trashed: ids.length, supported: unsub.supported, unsubscribed: unsub.unsubscribed };
        };

        // One sender's problem must never fail the whole batch: report it and carry on
        const zapSender = async (sender) => {
            try {
                return await zapSenderOnce(sender);
            } catch (err) {
                console.error('Zap sender failed:', err.code || (err.response && err.response.status) || 'error');
                return { sender, trashed: 0, supported: false, unsubscribed: false, failed: true };
            }
        };

        // Only accept plain email addresses (blocks search-operator tricks)
        const validSenders = senders.filter(s => typeof s === 'string' && /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+$/.test(s));

        // 5 senders at a time keeps it quick without tripping Gmail's speed limits
        const results = [];
        for (let i = 0; i < validSenders.length; i += 5) {
            results.push(...await Promise.all(validSenders.slice(i, i + 5).map(zapSender)));
        }

        const trashed = results.reduce((sum, r) => sum + r.trashed, 0);
        const unsubscribed = results.filter(r => r.unsubscribed).length;
        const failed = results.filter(r => r.failed).length;

        console.log(`⚡ Zapped ${results.length} senders (${unsubscribed} unsubscribed, ${trashed} emails moved to Trash, ${failed} failed)`);

        res.json({
            success: true,
            count: results.length,
            trashed: trashed,
            unsubscribed: unsubscribed,
            failed: failed,
            results: results,
            message: `Unsubscribed from ${unsubscribed} of ${results.length} senders and moved ${trashed} emails to Trash`
        });
    } catch (error) {
        console.error('Zap Error:', error.message);
        res.status(500).json({
            success: false,
            message: 'Failed to process unsubscribe requests'
        });
    }
});

// ============================================
// WHO IS SIGNED IN (the app asks this when it opens)
// ============================================

app.get('/api/me', (req, res) => {
    const found = getUserSession(req);
    if (!found) return res.json({ signedIn: false });
    res.json({
        signedIn: true,
        email: found.email,
        provider: found.provider,
        paid: !!(found.paid || found.compAccess)
    });
});

// ============================================
// SIGN OUT / DELETE MY DATA
// Revokes Unsub's Google access (so the permission disappears from the customer's
// Google Account), forgets the login from server memory and removes the cookie.
// ============================================

app.post('/api/disconnect', async (req, res) => {
    const sid = readCookie(req, SESSION_COOKIE);
    const found = sid && activeSessions[sid];
    if (found) {
        delete activeSessions[sid];
        const token = found.tokens && (found.tokens.refresh_token || found.tokens.access_token);
        if (token) {
            try {
                await makeOAuthClient().revokeToken(token);
            } catch (e) {
                console.error('Token revoke failed:', e.message);
            }
        }
        console.log('👋 Gmail disconnected and access revoked');
    }
    res.clearCookie(SESSION_COOKIE, { path: '/', secure: true, httpOnly: true, sameSite: 'lax' });
    res.json({ success: true });
});

// ============================================
// STRIPE: START CHECKOUT (subscription tied to the connected Gmail address)
// ============================================

app.post('/api/checkout', async (req, res) => {
    const userSession = getUserSession(req);
    if (!userSession) {
        return res.status(401).json({ success: false, message: 'Please connect your Gmail first.' });
    }

    try {
        if (userSession.compAccess || await isPaid(userSession)) {
            return res.json({ success: true, alreadyPaid: true });
        }

        const base = siteUrl(req);
        const params = {
            mode: 'subscription',
            'line_items[0][price]': await getPriceId(),
            'line_items[0][quantity]': 1,
            client_reference_id: userSession.email,
            success_url: `${base}/?checkout=success`,
            cancel_url: `${base}/?checkout=cancelled`
        };
        // Reuse their old Stripe customer if they subscribed before; otherwise
        // lock the checkout to their Gmail address so the payment matches their login.
        if (userSession.stripeCustomerId) params.customer = userSession.stripeCustomerId;
        else params.customer_email = userSession.email;

        const checkout = await stripeRequest('POST', '/checkout/sessions', params);
        res.json({ success: true, url: checkout.url });
    } catch (err) {
        console.error('Checkout Error:', err.message);
        // Backup plan: the payment link, with the email locked to their Gmail address
        res.json({
            success: true,
            url: `${STRIPE_PAYMENT_LINK}?locked_prefilled_email=${encodeURIComponent(userSession.email)}`
        });
    }
});

// ============================================
// ACCESS CODE: unlock without paying (reviewers / complimentary access)
// ============================================

app.post('/api/redeem-code', (req, res) => {
    const userSession = getUserSession(req);
    if (!userSession) {
        return res.status(401).json({ success: false, message: 'Please connect your Gmail first.' });
    }

    // Limit guesses so codes can't be found by trial and error
    userSession.codeAttempts = (userSession.codeAttempts || 0) + 1;
    if (userSession.codeAttempts > 5) {
        return res.status(429).json({ success: false, message: 'Too many attempts. Please reconnect Gmail and try again later.' });
    }

    if (ACCESS_CODES.length && accessCodeMatches(req.body && req.body.code)) {
        userSession.compAccess = true;
        console.log('🎟️ Access code redeemed');
        return res.json({ success: true });
    }
    res.status(400).json({ success: false, message: "That code isn't valid. Please check it and try again." });
});

// ============================================
// STRIPE: CUSTOMER BILLING PORTAL (cancel / update card)
// ============================================

app.post('/api/billing-portal', async (req, res) => {
    const userSession = getUserSession(req);
    if (!userSession) {
        return res.status(401).json({ success: false, message: 'Please connect your Gmail first.' });
    }

    try {
        if (!userSession.stripeCustomerId) await isPaid(userSession);
        if (!userSession.stripeCustomerId) {
            return res.status(404).json({ success: false, message: 'No subscription found for ' + userSession.email });
        }
        const portal = await stripeRequest('POST', '/billing_portal/sessions', {
            customer: userSession.stripeCustomerId,
            return_url: siteUrl(req) + '/'
        });
        res.json({ success: true, url: portal.url });
    } catch (err) {
        console.error('Billing Portal Error:', err.message);
        res.status(500).json({ success: false, message: 'Could not open the billing portal. Please email jenny@jentlestay.com.' });
    }
});

// ============================================
// HEALTH CHECK (yes/no settings only – nothing about customers)
// ============================================

app.get('/health', (req, res) => {
    res.json({
        status: 'healthy',
        gmailConfigured: !!GMAIL_CLIENT_ID,
        gmailSecretConfigured: !!GMAIL_CLIENT_SECRET,
        stripeConfigured: !!STRIPE_SECRET_KEY
    });
});

// ============================================
// NOT FOUND + ERRORS (plain messages, never technical details)
// ============================================

app.use((req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ success: false, message: 'Not found' });
    res.status(404).type('text/plain').send('Not found');
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error('Server error:', err.message);
    const safeStatus = status >= 400 && status < 600 ? status : 500;
    if (req.path.startsWith('/api/')) {
        return res.status(safeStatus).json({ success: false, message: safeStatus < 500 ? 'Bad request' : 'Something went wrong. Please try again.' });
    }
    res.status(safeStatus).type('text/plain').send(safeStatus < 500 ? 'Bad request' : 'Something went wrong');
});

// ============================================
// START SERVER
// ============================================

const server = app.listen(PORT, () => {
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`🧼 Unsub Backend Server`);
    console.log(`🚀 Running on port ${PORT}`);
    console.log(`🌐 ${APP_ORIGIN}`);
    console.log(`📧 Gmail OAuth: ${GMAIL_CLIENT_ID && GMAIL_CLIENT_SECRET ? 'Configured ✅' : 'Not configured ⚠️'}`);
    console.log(`📧 Azure OAuth: ${AZURE_CLIENT_ID ? 'Configured ✅' : 'Not configured ⚠️'}`);
    console.log(`💳 Stripe: ${STRIPE_SECRET_KEY ? 'Configured ✅' : 'NOT configured ⚠️ (set STRIPE_SECRET_KEY on Render – nobody can get in until you do)'}`);
    console.log(`🎟️ Access codes: ${ACCESS_CODES.length ? ACCESS_CODES.length + ' set ✅' : 'none set'}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
});

// Graceful shutdown
process.on('SIGTERM', () => {
    console.log('SIGTERM signal received: closing HTTP server');
    server.close(() => {
        console.log('HTTP server closed');
    });
});