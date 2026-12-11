/**
 * VA.gov "Sign in with VA" client for the Veteran Service History and
 * Eligibility API (Authorization Code Grant).
 *
 * Docs: https://developer.va.gov/explore/api/veteran-service-history-and-eligibility/authorization-code
 *
 * Modes (VA_MODE):
 *   live     real VA OAuth; needs VA_CLIENT_ID, VA_CLIENT_SECRET (VA_ENV=sandbox|production)
 *   mock     local fixtures, never allowed when NODE_ENV=production
 *   disabled verification unavailable
 */

const crypto = require('crypto');
const { PERSONAS } = require('./va-fixtures');

const isProduction = process.env.NODE_ENV === 'production';
const CLIENT_ID = process.env.VA_CLIENT_ID || '';
const CLIENT_SECRET = process.env.VA_CLIENT_SECRET || '';
const VA_ENV = process.env.VA_ENV === 'production' ? 'production' : 'sandbox';
const BASE = VA_ENV === 'production' ? 'https://api.va.gov' : 'https://sandbox-api.va.gov';
const OAUTH = `${BASE}/oauth2/veteran-verification/v1`;
const API = `${BASE}/services/veteran_verification/v2`;
const SCOPES = 'openid profile service_history.read veteran_status.read';

function resolveMode() {
    const requested = process.env.VA_MODE;
    if (requested === 'mock') return isProduction ? 'disabled' : 'mock';
    if (requested === 'disabled') return 'disabled';
    if (CLIENT_ID && CLIENT_SECRET) {
        if (isProduction && !process.env.IDENTITY_HASH_SECRET) {
            console.error('[VA] IDENTITY_HASH_SECRET is not set; VA verification is disabled');
            return 'disabled';
        }
        return 'live';
    }
    return isProduction ? 'disabled' : 'mock';
}
const MODE = resolveMode();

// Keyed hash so one VA identity can back only one account, without storing the ICN.
const HASH_SECRET = process.env.IDENTITY_HASH_SECRET || (isProduction ? '' : 'dev-only-identity-secret');

function identityHash(parts) {
    if (!HASH_SECRET) throw new Error('IDENTITY_HASH_SECRET is not set');
    return crypto.createHmac('sha256', HASH_SECRET).update(parts.join('|')).digest('hex');
}

// ---- pending authorization requests (state -> who started it) --------------------

const pending = new Map(); // state -> { userId, browserKeyHash, createdAt }
const STATE_TTL_MS = 10 * 60 * 1000;

function sweep() {
    const now = Date.now();
    for (const [k, v] of pending) if (now - v.createdAt > STATE_TTL_MS) pending.delete(k);
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/**
 * Begin a verification. Returns the URL to send the browser to, and a browser
 * key the caller must set as an HttpOnly cookie. The callback only succeeds in
 * the browser that started the flow, so nobody can attach their VA identity to
 * someone else's account by sharing a link.
 */
function startAuthorization(userId, redirectUri) {
    sweep();
    const state = crypto.randomBytes(24).toString('base64url');
    const browserKey = crypto.randomBytes(24).toString('base64url');
    pending.set(state, { userId, browserKeyHash: sha256(browserKey), createdAt: Date.now() });

    let url;
    if (MODE === 'mock') {
        url = `/auth/va/mock?state=${encodeURIComponent(state)}`;
    } else {
        const q = new URLSearchParams({
            client_id: CLIENT_ID,
            redirect_uri: redirectUri,
            response_type: 'code',
            scope: SCOPES,
            state,
        });
        url = `${OAUTH}/authorization?${q}`;
    }
    return { url, browserKey };
}

/** Consume a state from the callback. Returns the userId or throws. */
function consumeState(state, browserKey) {
    sweep();
    const entry = pending.get(state);
    pending.delete(state);
    if (!entry) throw Object.assign(new Error('Verification link expired. Please start again.'), { code: 'expired' });
    if (!browserKey || sha256(browserKey) !== entry.browserKeyHash) {
        throw Object.assign(new Error('Finish verification in the same browser you started it in.'), { code: 'browser_mismatch' });
    }
    return entry.userId;
}

// ---- VA calls --------------------------------------------------------------------

async function exchangeCode(code, redirectUri) {
    if (MODE === 'mock') {
        const id = String(code).replace(/^mock:/, '');
        if (!PERSONAS[id]) throw new Error('Unknown mock persona');
        return { access_token: `mock:${id}`, patient: `MOCK-${id}` };
    }
    const res = await fetch(`${OAUTH}/token`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64'),
        },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) {
        throw new Error(`VA token exchange failed (${res.status}): ${body.error || 'no token'}`);
    }
    return body;
}

async function vaGet(path, accessToken) {
    if (MODE === 'mock') {
        const persona = PERSONAS[accessToken.replace(/^mock:/, '')];
        if (persona.error) throw new Error('VA service unavailable (mock)');
        return path === '/service_history' ? persona.history : persona.status;
    }
    const res = await fetch(`${API}${path}`, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    });
    if (res.status === 404) return null;
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`VA ${path} failed (${res.status})`);
    return body;
}

/** Best-effort: we only need the token once, so hand it back. */
async function revoke(accessToken) {
    if (MODE !== 'live') return;
    try {
        await fetch(`${OAUTH}/revoke`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Authorization: 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64'),
            },
            body: new URLSearchParams({ token: accessToken, token_type_hint: 'access_token' }),
        });
    } catch { /* ignore */ }
}

/**
 * Run the whole back-channel: code -> token -> service history + status.
 * Returns { history, status, identityHash }.
 */
async function fetchVeteranRecord(code, redirectUri) {
    const token = await exchangeCode(code, redirectUri);
    try {
        const [history, status] = await Promise.all([
            vaGet('/service_history', token.access_token),
            vaGet('/status', token.access_token).catch(() => null),
        ]);
        const first = history?.data?.[0]?.attributes || {};
        const hash = token.patient
            ? identityHash(['icn', token.patient])
            : identityHash(['name', (first.first_name || '').toLowerCase(), (first.last_name || '').toLowerCase(), first.start_date || '', first.branch_of_service || '']);
        return { history, status, identityHash: hash };
    } finally {
        revoke(token.access_token);
    }
}

function mockPickerHtml(state) {
    const items = Object.entries(PERSONAS).map(([id, p]) =>
        `<li><a href="/auth/va/callback?code=mock:${id}&state=${encodeURIComponent(state)}">${p.label}</a></li>`
    ).join('');
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Mock VA.gov sign-in</title>
<style>body{font-family:ui-monospace,monospace;background:#111;color:#ddd;max-width:640px;margin:60px auto;padding:0 20px}
a{color:#00ff41}li{margin:12px 0}.note{color:#ffaa00;font-size:12px}</style></head><body>
<h2>MOCK VA.GOV SIGN-IN</h2><p class="note">Development only. Pick the veteran VA would return.</p>
<ul>${items}</ul><p><a href="/auth/va/callback?error=access_denied&state=${encodeURIComponent(state)}">Cancel (deny consent)</a></p>
</body></html>`;
}

module.exports = {
    MODE, VA_ENV, startAuthorization, consumeState, fetchVeteranRecord, mockPickerHtml,
};
