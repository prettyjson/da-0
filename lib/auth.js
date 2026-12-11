/**
 * Login (who you are) is separate from VA verification (what you served as).
 *
 * AUTH_MODE:
 *   supabase  email OTP / Google via Supabase Auth; the browser sends
 *             "Authorization: Bearer <supabase access token>"
 *   dev       no Supabase configured and not production: "Bearer dev:<email>"
 *   disabled  production without Supabase: every request is refused
 */

const { createClient } = require('@supabase/supabase-js');

const isProduction = process.env.NODE_ENV === 'production';
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';

const supabase = SUPABASE_URL && SUPABASE_ANON_KEY
    ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
    : null;

const AUTH_MODE = supabase ? 'supabase' : (isProduction ? 'disabled' : 'dev');

// Verifying a Supabase token is a network call, so remember good ones briefly.
const cache = new Map(); // token -> { identity, expires }
const CACHE_MS = 60 * 1000;

/** Resolve a bearer token to { subject, email } or null. */
async function verifyToken(token) {
    if (!token) return null;

    if (AUTH_MODE === 'dev') {
        const m = token.match(/^dev:(.+@.+)$/);
        if (!m) return null;
        const email = m[1].trim().toLowerCase();
        return { subject: `dev:${email}`, email };
    }
    if (AUTH_MODE !== 'supabase') return null;

    const hit = cache.get(token);
    if (hit && hit.expires > Date.now()) return hit.identity;

    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return null;
    const identity = { subject: `supabase:${data.user.id}`, email: (data.user.email || '').toLowerCase() || null };
    cache.set(token, { identity, expires: Date.now() + CACHE_MS });
    if (cache.size > 5000) cache.delete(cache.keys().next().value);
    return identity;
}

function bearer(req) {
    const h = req.headers.authorization || '';
    return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

function publicAuthConfig() {
    return {
        authMode: AUTH_MODE,
        supabaseUrl: AUTH_MODE === 'supabase' ? SUPABASE_URL : null,
        supabaseAnonKey: AUTH_MODE === 'supabase' ? SUPABASE_ANON_KEY : null,
    };
}

module.exports = { AUTH_MODE, verifyToken, bearer, publicAuthConfig };
