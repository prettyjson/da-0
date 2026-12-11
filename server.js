const express = require('express');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');
const { initDatabase, getDatabase, SEED_DEMO } = require('./db/init');
const cfVoice = require('./cloudflare-voice');
const auth = require('./lib/auth');
const va = require('./lib/va');
const { buildServiceProfile, publicProfile } = require('./lib/service-profile');
const { normalizeAudience, matchesAudience, describeAudience, parseStored } = require('./lib/audience');
const account = require('./lib/account');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3001;
const isProduction = process.env.NODE_ENV === 'production';
// Wallet login, USDC dues, treasury, points and leaderboard. Off for v1.
const FEATURE_CRYPTO = process.env.FEATURE_CRYPTO === 'true';

const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: '/ws' });

initDatabase();
const db = () => getDatabase();

app.set('trust proxy', 1);
app.use(express.json({ limit: '10mb' })); // base64 image attachments
const staticDir = isProduction ? path.join(__dirname, 'dist') : __dirname;
app.use(express.static(staticDir));

// ============ HELPERS ============

const nowIso = () => new Date().toISOString();
const JSON_FIELDS = ['branches', 'components', 'eras', 'deployments', 'episodes'];
const BOOL_FIELDS = ['combat', 'retired', 'currently_serving', 'honorable'];

function loadProfile(userId) {
    const row = db().prepare('SELECT * FROM service_profiles WHERE user_id = ?').get(userId);
    if (!row) return null;
    for (const f of JSON_FIELDS) {
        try { row[f] = row[f] ? JSON.parse(row[f]) : []; } catch { row[f] = []; }
    }
    for (const f of BOOL_FIELDS) row[f] = row[f] === 1;
    return row;
}

function saveProfile(userId, p, source) {
    db().prepare(`INSERT INTO service_profiles
        (user_id, branch, branches, component, components, pay_grade, rank_group, rank_abbrev, rank_title,
         combat, retired, currently_serving, honorable, discharge_category, title38_status, title38_reason,
         service_start, service_end, eras, deployments, episodes, source, verified_at)
        VALUES (@user_id, @branch, @branches, @component, @components, @pay_grade, @rank_group, @rank_abbrev, @rank_title,
         @combat, @retired, @currently_serving, @honorable, @discharge_category, @title38_status, @title38_reason,
         @service_start, @service_end, @eras, @deployments, @episodes, @source, @verified_at)
        ON CONFLICT(user_id) DO UPDATE SET
         branch=excluded.branch, branches=excluded.branches, component=excluded.component, components=excluded.components,
         pay_grade=excluded.pay_grade, rank_group=excluded.rank_group, rank_abbrev=excluded.rank_abbrev, rank_title=excluded.rank_title,
         combat=excluded.combat, retired=excluded.retired, currently_serving=excluded.currently_serving, honorable=excluded.honorable,
         discharge_category=excluded.discharge_category, title38_status=excluded.title38_status, title38_reason=excluded.title38_reason,
         service_start=excluded.service_start, service_end=excluded.service_end, eras=excluded.eras,
         deployments=excluded.deployments, episodes=excluded.episodes, source=excluded.source, verified_at=excluded.verified_at`)
        .run({
            user_id: userId,
            branch: p.branch, branches: JSON.stringify(p.branches), component: p.component, components: JSON.stringify(p.components),
            pay_grade: p.pay_grade, rank_group: p.rank_group, rank_abbrev: p.rank_abbrev, rank_title: p.rank_title,
            combat: p.combat ? 1 : 0, retired: p.retired ? 1 : 0, currently_serving: p.currently_serving ? 1 : 0, honorable: p.honorable ? 1 : 0,
            discharge_category: p.discharge_category, title38_status: p.title38_status, title38_reason: p.title38_reason,
            service_start: p.service_start, service_end: p.service_end, eras: JSON.stringify(p.eras),
            deployments: JSON.stringify(p.deployments), episodes: JSON.stringify(p.episodes), source, verified_at: nowIso(),
        });
}

function uniqueUsername(email) {
    const base = (String(email || 'member').split('@')[0] || 'member')
        .toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20) || 'MEMBER';
    let name = base;
    for (let i = 2; db().prepare('SELECT 1 FROM users WHERE username = ?').get(name); i++) name = `${base}_${i}`;
    return name;
}

function findOrCreateUser(identity) {
    let user = db().prepare('SELECT * FROM users WHERE auth_subject = ?').get(identity.subject);
    if (user) return user;
    // Claim an unlinked row with the same email (demo members in development).
    if (identity.email) {
        user = db().prepare('SELECT * FROM users WHERE lower(email) = ? AND auth_subject IS NULL').get(identity.email);
        if (user) {
            db().prepare('UPDATE users SET auth_subject = ? WHERE id = ?').run(identity.subject, user.id);
            return { ...user, auth_subject: identity.subject };
        }
    }
    const { lastInsertRowid } = db().prepare(`INSERT INTO users (username, email, auth_subject, verification_status, join_date, stake_percentage)
        VALUES (?, ?, ?, 'unverified', ?, 0)`).run(uniqueUsername(identity.email), identity.email, identity.subject, nowIso().slice(0, 10));
    return db().prepare('SELECT * FROM users WHERE id = ?').get(lastInsertRowid);
}

async function userFromToken(token) {
    const identity = await auth.verifyToken(token);
    return identity ? findOrCreateUser(identity) : null;
}

// What other members can see about someone
function memberCard(u, profile = loadProfile(u.id)) {
    return {
        id: u.id,
        username: u.username,
        is_online: u.is_online === 1,
        join_date: u.join_date,
        profile: publicProfile(profile),
    };
}

function myMembership(userId) {
    return new Set(db().prepare('SELECT channel_id FROM channel_members WHERE user_id = ?').all(userId).map(r => r.channel_id));
}

function canAccessChannel(userId, profile, channel, memberOf) {
    if (!channel) return false;
    if (channel.type === 'dm' || channel.is_private) {
        const set = memberOf || myMembership(userId);
        return set.has(channel.id);
    }
    return matchesAudience(profile, channel.audience);
}

function withAudienceLabel(row) {
    return { ...row, audience: parseStored(row.audience), audience_label: describeAudience(row.audience) };
}

function parseCookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
        const i = part.indexOf('=');
        if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
}

function vaRedirectUri(req) {
    return process.env.VA_REDIRECT_URI || `${req.protocol}://${req.get('host')}/auth/va/callback`;
}

// ============ WEBSOCKET ============
// Clients authenticate with their first message: { type: 'auth', token }.

const netClients = new Map(); // netId -> Set<ws>
const socketsByUser = new Map(); // userId -> count

wss.on('connection', (ws) => {
    ws.user = null;
    const authTimer = setTimeout(() => { if (!ws.user) ws.close(4401, 'auth required'); }, 10000);

    ws.on('message', async (raw) => {
        let data;
        try { data = JSON.parse(raw); } catch { return; }

        if (data.type === 'auth') {
            const user = await userFromToken(data.token).catch(() => null);
            if (!user || user.verification_status !== 'verified') return ws.close(4403, 'not a verified member');
            clearTimeout(authTimer);
            ws.user = user;
            ws.profile = loadProfile(user.id);
            socketsByUser.set(user.id, (socketsByUser.get(user.id) || 0) + 1);
            db().prepare('UPDATE users SET is_online = 1 WHERE id = ?').run(user.id);
            ws.send(JSON.stringify({ event: 'auth:ok' }));
            return;
        }
        if (!ws.user) return;

        if (data.type === 'subscribe' && data.netId) {
            const net = db().prepare('SELECT * FROM nets WHERE id = ?').get(data.netId);
            if (!net || !matchesAudience(ws.profile, net.audience)) return;
            const key = String(data.netId);
            if (!netClients.has(key)) netClients.set(key, new Set());
            netClients.get(key).add(ws);
            ws.currentNetId = key;
        }
        if (data.type === 'unsubscribe' && ws.currentNetId) {
            netClients.get(ws.currentNetId)?.delete(ws);
            ws.currentNetId = null;
        }
    });

    ws.on('close', () => {
        clearTimeout(authTimer);
        if (ws.currentNetId) {
            const set = netClients.get(ws.currentNetId);
            set?.delete(ws);
            if (set && set.size === 0) netClients.delete(ws.currentNetId);
        }
        if (ws.user) {
            const left = (socketsByUser.get(ws.user.id) || 1) - 1;
            if (left <= 0) {
                socketsByUser.delete(ws.user.id);
                db().prepare('UPDATE users SET is_online = 0 WHERE id = ?').run(ws.user.id);
            } else {
                socketsByUser.set(ws.user.id, left);
            }
        }
    });
});

function send(ws, payload) {
    if (ws.readyState === WebSocket.OPEN) ws.send(payload);
}

function broadcastToNet(netId, event, data) {
    const clients = netClients.get(String(netId));
    if (!clients) return;
    const payload = JSON.stringify({ event, data, netId });
    clients.forEach(c => send(c, payload));
}

/** Send only to authenticated sockets that pass `allow(ws)`. */
function broadcastWhere(allow, event, data) {
    const payload = JSON.stringify({ event, data });
    wss.clients.forEach(c => { if (c.user && allow(c)) send(c, payload); });
}

function broadcastToChannelReaders(channel, event, data) {
    broadcastWhere(c => canAccessChannel(c.user.id, c.profile, channel), event, data);
}

function broadcastToNetAudience(net, event, data) {
    broadcastWhere(c => matchesAudience(c.profile, net.audience), event, data);
}

// ============ PUBLIC ROUTES ============

// Privacy policy and terms. Company name and contact come from the environment.
const LEGAL = {
    COMPANY: process.env.LEGAL_ENTITY_NAME || 'The O Club',
    CONTACT_EMAIL: process.env.CONTACT_EMAIL || 'privacy@example.com',
    EFFECTIVE_DATE: process.env.POLICY_EFFECTIVE_DATE || 'December 10, 2026',
    DORMANT_MONTHS: String(account.DORMANT_MONTHS),
    STYLE: fs.readFileSync(path.join(__dirname, 'legal', 'legal.css'), 'utf8'),
};
if (isProduction && !process.env.CONTACT_EMAIL) console.error('[legal] CONTACT_EMAIL is not set; policies show a placeholder address');
for (const page of ['privacy', 'terms']) {
    const file = path.join(__dirname, 'legal', `${page}.html`);
    app.get(`/${page}`, (req, res) => {
        const html = fs.readFileSync(file, 'utf8').replace(/\{\{(\w+)\}\}/g, (m, key) => LEGAL[key] ?? m);
        res.type('html').send(html);
    });
}

app.get('/api/config', (req, res) => {
    res.json({
        ...auth.publicAuthConfig(),
        vaMode: va.MODE,
        vaEnv: va.VA_ENV,
        features: { crypto: FEATURE_CRYPTO },
        voiceEnabled: cfVoice.isEnabled(),
    });
});

app.get('/api/voice/config', (req, res) => {
    res.json({ enabled: cfVoice.isEnabled() });
});

// Development-only stand-in for the VA.gov consent screen
app.get('/auth/va/mock', (req, res) => {
    if (va.MODE !== 'mock') return res.status(404).send('Not found');
    res.type('html').send(va.mockPickerHtml(String(req.query.state || '')));
});

// VA.gov sends the browser back here after the veteran signs in and consents.
app.get('/auth/va/callback', async (req, res) => {
    const { code, state, error } = req.query;
    const browserKey = parseCookies(req).va_flow;
    res.clearCookie('va_flow', { path: '/auth/va' });

    let userId;
    try {
        userId = va.consumeState(String(state || ''), browserKey);
    } catch (e) {
        return res.redirect(`/?va=error&reason=${e.code || 'invalid_state'}`);
    }
    if (error || !code) return res.redirect('/?va=cancelled');

    try {
        const record = await va.fetchVeteranRecord(String(code), vaRedirectUri(req));

        const taken = db().prepare('SELECT id FROM users WHERE va_identity_hash = ? AND id != ?').get(record.identityHash, userId);
        if (taken) return res.redirect('/?va=error&reason=already_linked');

        const profile = buildServiceProfile(record.history, record.status);
        if (!profile) {
            const vaReason = record.status?.data?.attributes?.not_confirmed_reason;
            const reason = vaReason === 'PERSON_NOT_FOUND' ? 'no_record' : 'no_service_history';
            db().prepare(`UPDATE users SET verification_status = 'waitlist', waitlist_reason = ?, waitlisted_at = ?
                WHERE id = ? AND verification_status != 'verified'`).run(reason, nowIso(), userId);
            return res.redirect('/?va=waitlist');
        }

        db().transaction(() => {
            saveProfile(userId, profile, va.MODE === 'mock' ? 'mock' : 'va');
            db().prepare(`UPDATE users SET verification_status = 'verified', verified_at = ?, va_identity_hash = ?,
                waitlist_reason = NULL, rank_code = ?, rank_title = ? WHERE id = ?`)
                .run(nowIso(), record.identityHash, profile.pay_grade, profile.rank_abbrev, userId);
        })();
        return res.redirect('/?va=verified');
    } catch (e) {
        console.error('[VA] verification failed:', e.message);
        return res.redirect('/?va=error&reason=va_unavailable');
    }
});

// ============ SIGNED-IN ROUTES (verification not required) ============

async function requireAuth(req, res, next) {
    if (auth.AUTH_MODE === 'disabled') {
        return res.status(503).json({ error: 'Sign-in is not configured on this server' });
    }
    try {
        const user = await userFromToken(auth.bearer(req));
        if (!user) return res.status(401).json({ error: 'Sign in required' });
        // Last activity, for the dormant-account rule. At most one write an hour.
        const hourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
        if (!user.last_seen_at || user.last_seen_at < hourAgo) {
            db().prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(nowIso(), user.id);
        }
        req.user = user;
        next();
    } catch (e) {
        console.error('Auth error:', e);
        res.status(401).json({ error: 'Sign in required' });
    }
}

function requireMember(req, res, next) {
    if (req.user.verification_status !== 'verified') {
        return res.status(403).json({ error: 'VA verification required', status: req.user.verification_status });
    }
    req.profile = loadProfile(req.user.id);
    next();
}

app.get('/api/me', requireAuth, (req, res) => {
    const u = req.user;
    const profile = loadProfile(u.id);
    res.json({
        id: u.id,
        username: u.username,
        email: u.email,
        join_date: u.join_date,
        verification_status: u.verification_status,
        verified_at: u.verified_at,
        waitlist_reason: u.waitlist_reason,
        // Your own record includes the private fields
        profile: profile ? {
            ...publicProfile(profile),
            honorable: profile.honorable,
            discharge_category: profile.discharge_category,
            title38_status: profile.title38_status,
            source: profile.source,
        } : null,
    });
});

app.post('/api/me/logout', requireAuth, (req, res) => {
    db().prepare('UPDATE users SET is_online = 0 WHERE id = ?').run(req.user.id);
    res.json({ success: true });
});

// Permanently delete your account and everything in it. Open to waitlisted users too.
async function deleteAccount(user) {
    const { activeNets } = account.deleteUserData(db(), user.id);
    for (const netId of activeNets) {
        cfVoice.leaveRoom(netId, user.id).catch(() => {});
        broadcastToNet(netId, 'net:participant:leave', { userId: user.id });
    }
    wss.clients.forEach(c => { if (c.user?.id === user.id) c.close(4401, 'account deleted'); });
    return auth.deleteAuthAccount(user.auth_subject).catch(err => {
        console.error('[account] sign-in account delete failed:', err.message);
        return false;
    });
}

app.delete('/api/me', requireAuth, async (req, res) => {
    if (req.body?.confirm !== 'DELETE') return res.status(400).json({ error: 'Send {"confirm":"DELETE"} to delete your account' });
    const signInDeleted = await deleteAccount(req.user);
    console.log(`[account] deleted user ${req.user.id}${signInDeleted ? '' : ' (sign-in account NOT deleted)'}`);
    res.json({ deleted: true, signInDeleted });
});

app.post('/api/va/start', requireAuth, (req, res) => {
    if (va.MODE === 'disabled') {
        return res.status(503).json({ error: 'VA verification is not configured on this server' });
    }
    const { url, browserKey } = va.startAuthorization(req.user.id, vaRedirectUri(req));
    res.cookie('va_flow', browserKey, {
        httpOnly: true, sameSite: 'lax', secure: isProduction, path: '/auth/va', maxAge: 10 * 60 * 1000,
    });
    res.json({ url });
});

// Record who invited you. Works before verification so the link survives signup.
app.post('/api/invites/use', requireAuth, (req, res) => {
    const code = String(req.body.code || '').toUpperCase();
    const userId = req.user.id;
    if (req.user.referred_by) return res.status(400).json({ error: 'Already referred' });

    const invite = db().prepare('SELECT * FROM invites WHERE code = ?').get(code);
    if (!invite) return res.status(404).json({ error: 'Invalid invite code' });
    if (invite.used_by) return res.status(400).json({ error: 'Invite code already used' });
    if (invite.created_by === userId) return res.status(400).json({ error: 'Cannot use your own invite' });
    if (invite.expires_at && new Date(invite.expires_at) < new Date()) return res.status(400).json({ error: 'Invite code expired' });

    db().prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE id = ?').run(userId, nowIso(), invite.id);
    db().prepare('UPDATE users SET referred_by = ? WHERE id = ?').run(invite.created_by, userId);
    const referrer = db().prepare('SELECT id, username FROM users WHERE id = ?').get(invite.created_by);
    res.json({ success: true, referrer });
});

// ============ MEMBERS ONLY BELOW ============
app.use('/api', requireAuth, requireMember);

app.get('/api/stats', (req, res) => {
    const total = db().prepare("SELECT COUNT(*) AS n FROM users WHERE verification_status = 'verified'").get().n;
    const online = db().prepare("SELECT COUNT(*) AS n FROM users WHERE verification_status = 'verified' AND is_online = 1").get().n;
    const liveNets = db().prepare("SELECT COUNT(*) AS n FROM nets WHERE status = 'live'").get().n;
    res.json({ total_members: total, active_nodes: online, live_nets: liveNets });
});

// ============ MEMBERS ============

app.get('/api/members', (req, res) => {
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const offset = parseInt(req.query.offset) || 0;
    const users = db().prepare(`SELECT * FROM users WHERE verification_status = 'verified'
        ORDER BY is_online DESC, username ASC LIMIT ? OFFSET ?`).all(limit, offset);
    const total = db().prepare("SELECT COUNT(*) AS n FROM users WHERE verification_status = 'verified'").get().n;
    res.json({ members: users.map(u => memberCard(u)), total });
});

app.get('/api/members/:id', (req, res) => {
    const u = db().prepare("SELECT * FROM users WHERE id = ? AND verification_status = 'verified'").get(req.params.id);
    if (!u) return res.status(404).json({ error: 'Member not found' });
    res.json(memberCard(u));
});

app.get('/api/profile/:userId', (req, res) => {
    const u = db().prepare("SELECT * FROM users WHERE id = ? AND verification_status = 'verified'").get(req.params.userId);
    if (!u) return res.status(404).json({ error: 'Member not found' });
    res.json(memberCard(u));
});

app.get('/api/users/search', (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json([]);
    const users = db().prepare(`SELECT * FROM users WHERE verification_status = 'verified' AND username LIKE ?
        ORDER BY username ASC LIMIT 20`).all(`%${q.toUpperCase()}%`);
    res.json(users.map(u => {
        const card = memberCard(u);
        return { id: card.id, username: card.username, rank_abbrev: card.profile?.rank_abbrev, branch_label: card.profile?.branch_label };
    }));
});

// ============ CHANNELS ============

app.get('/api/channels', (req, res) => {
    const memberOf = myMembership(req.user.id);
    const channels = db().prepare('SELECT * FROM channels ORDER BY type ASC, id ASC').all()
        .filter(c => canAccessChannel(req.user.id, req.profile, c, memberOf))
        .map(c => {
            const row = withAudienceLabel(c);
            if (c.type === 'dm') {
                const other = db().prepare(`SELECT u.username FROM channel_members cm JOIN users u ON u.id = cm.user_id
                    WHERE cm.channel_id = ? AND cm.user_id != ?`).get(c.id, req.user.id);
                row.name = `DM_${other?.username || 'UNKNOWN'}`;
            }
            return row;
        });
    res.json(channels);
});

function channelFor(req, res) {
    const channel = db().prepare('SELECT * FROM channels WHERE id = ?').get(req.params.id);
    if (!channel) { res.status(404).json({ error: 'Channel not found' }); return null; }
    if (!canAccessChannel(req.user.id, req.profile, channel)) {
        res.status(403).json({ error: 'This channel is limited to ' + describeAudience(channel.audience) });
        return null;
    }
    return channel;
}

function groupedReactions(messageId) {
    const grouped = {};
    db().prepare(`SELECT mr.emoji, mr.user_id, u.username FROM message_reactions mr
        JOIN users u ON mr.user_id = u.id WHERE mr.message_id = ? ORDER BY mr.created_at`).all(messageId)
        .forEach(r => {
            grouped[r.emoji] = grouped[r.emoji] || { count: 0, users: [] };
            grouped[r.emoji].count++;
            grouped[r.emoji].users.push({ id: r.user_id, username: r.username });
        });
    return grouped;
}

app.get('/api/channels/:id/messages', (req, res) => {
    const channel = channelFor(req, res);
    if (!channel) return;
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const messages = req.query.before
        ? db().prepare(`SELECT m.*, u.username, u.rank_title FROM messages m JOIN users u ON m.user_id = u.id
            WHERE m.channel_id = ? AND m.timestamp < ? ORDER BY m.timestamp DESC LIMIT ?`).all(channel.id, req.query.before, limit)
        : db().prepare(`SELECT * FROM (SELECT m.*, u.username, u.rank_title FROM messages m JOIN users u ON m.user_id = u.id
            WHERE m.channel_id = ? ORDER BY m.timestamp DESC LIMIT ?) ORDER BY timestamp ASC`).all(channel.id, limit);
    messages.forEach(m => { m.reactions = groupedReactions(m.id); });
    res.json(messages);
});

app.post('/api/channels/:id/messages', (req, res) => {
    const channel = channelFor(req, res);
    if (!channel) return;
    const { content, replyToId, attachmentUrl, attachmentType } = req.body;
    const text = String(content || '').slice(0, 4000);
    if (!text && !attachmentUrl) return res.status(400).json({ error: 'Message is empty' });

    const result = db().prepare(`INSERT INTO messages (channel_id, user_id, content, reply_to_id, attachment_url, attachment_type, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(channel.id, req.user.id, text, replyToId || null, attachmentUrl || null, attachmentType || null, nowIso());
    const message = db().prepare(`SELECT m.*, u.username, u.rank_title FROM messages m JOIN users u ON m.user_id = u.id WHERE m.id = ?`)
        .get(result.lastInsertRowid);

    broadcastToChannelReaders(channel, 'channel:message', { channelId: channel.id, message });
    res.json(message);
});

function messageChannel(req, res) {
    const msg = db().prepare('SELECT channel_id FROM messages WHERE id = ?').get(req.params.id);
    if (!msg) { res.status(404).json({ error: 'Message not found' }); return null; }
    const channel = db().prepare('SELECT * FROM channels WHERE id = ?').get(msg.channel_id);
    if (!canAccessChannel(req.user.id, req.profile, channel)) { res.status(403).json({ error: 'No access' }); return null; }
    return channel;
}

app.post('/api/messages/:id/reactions', (req, res) => {
    const channel = messageChannel(req, res);
    if (!channel) return;
    const messageId = parseInt(req.params.id);
    const emoji = String(req.body.emoji || '').slice(0, 16);
    if (!emoji) return res.status(400).json({ error: 'Emoji required' });

    const existing = db().prepare('SELECT id FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
        .get(messageId, req.user.id, emoji);
    if (existing) {
        db().prepare('DELETE FROM message_reactions WHERE id = ?').run(existing.id);
    } else {
        db().prepare('INSERT INTO message_reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)')
            .run(messageId, req.user.id, emoji, nowIso());
    }
    const reactions = groupedReactions(messageId);
    broadcastToChannelReaders(channel, 'message:reactions', { messageId, channelId: channel.id, reactions });
    res.json({ reactions });
});

app.get('/api/messages/:id/reactions', (req, res) => {
    if (!messageChannel(req, res)) return;
    res.json({ reactions: groupedReactions(parseInt(req.params.id)) });
});

app.post('/api/channels', (req, res) => {
    const name = String(req.body.name || '').trim().toUpperCase().replace(/\s+/g, '_').slice(0, 40);
    const isPrivate = !!req.body.isPrivate;
    if (!name) return res.status(400).json({ error: 'Channel name is required' });

    let audience;
    try { audience = normalizeAudience(req.body.audience); } catch (e) { return res.status(400).json({ error: e.message }); }
    if (!matchesAudience(req.profile, audience)) {
        return res.status(403).json({ error: 'You can only create channels for groups you belong to' });
    }
    if (db().prepare("SELECT 1 FROM channels WHERE name = ? AND type = 'channel'").get(name)) {
        return res.status(400).json({ error: 'Channel name already exists' });
    }

    const result = db().prepare(`INSERT INTO channels (name, type, is_private, member_count, audience, created_by, created_at)
        VALUES (?, 'channel', ?, 0, ?, ?, ?)`).run(name, isPrivate ? 1 : 0, audience ? JSON.stringify(audience) : null, req.user.id, nowIso());
    const channel = db().prepare('SELECT * FROM channels WHERE id = ?').get(result.lastInsertRowid);
    if (isPrivate) db().prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel.id, req.user.id);

    broadcastToChannelReaders(channel, 'channel:created', withAudienceLabel(channel));
    res.json(withAudienceLabel(channel));
});

app.post('/api/dms/create', (req, res) => {
    const userId = req.user.id;
    const targetUserId = parseInt(req.body.targetUserId);
    if (!targetUserId) return res.status(400).json({ error: 'Target user is required' });
    if (userId === targetUserId) return res.status(400).json({ error: 'Cannot create DM with yourself' });

    const target = db().prepare("SELECT id, username FROM users WHERE id = ? AND verification_status = 'verified'").get(targetUserId);
    if (!target) return res.status(404).json({ error: 'Member not found' });

    const members = (id) => db().prepare(`SELECT u.id, u.username FROM users u JOIN channel_members cm ON cm.user_id = u.id
        WHERE cm.channel_id = ?`).all(id);
    const existing = db().prepare(`SELECT c.* FROM channels c WHERE c.type = 'dm'
        AND c.id IN (SELECT channel_id FROM channel_members WHERE user_id = ?)
        AND c.id IN (SELECT channel_id FROM channel_members WHERE user_id = ?)`).get(userId, targetUserId);
    if (existing) return res.json({ ...existing, name: `DM_${target.username}`, members: members(existing.id) });

    const { lastInsertRowid: channelId } = db().prepare(`INSERT INTO channels (name, type, is_private, member_count, created_by, created_at)
        VALUES (?, 'dm', 1, 2, ?, ?)`).run(`DM_${target.username}`, userId, nowIso());
    db().prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channelId, userId);
    db().prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channelId, targetUserId);

    const dm = db().prepare('SELECT * FROM channels WHERE id = ?').get(channelId);
    const payload = { ...dm, members: members(channelId) };
    broadcastWhere(c => c.user.id === userId || c.user.id === targetUserId, 'dm:created', payload);
    res.json({ ...payload, name: `DM_${target.username}` });
});

// ============ INVITES / REFERRALS ============

function generateInviteCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = require('crypto').randomBytes(6);
    return 'VET-' + Array.from(bytes, b => chars[b % chars.length]).join('');
}

function getWeekStart() {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - d.getUTCDay());
    d.setUTCHours(0, 0, 0, 0);
    return d.toISOString();
}

app.get('/api/invites/:userId', (req, res) => {
    if (parseInt(req.params.userId) !== req.user.id) return res.status(403).json({ error: 'Only your own invites' });
    const userId = req.user.id;
    const invites = db().prepare(`SELECT i.*, u.username as used_by_username FROM invites i
        LEFT JOIN users u ON i.used_by = u.id WHERE i.created_by = ? ORDER BY i.created_at DESC`).all(userId);
    const weekly = db().prepare('SELECT COUNT(*) AS n FROM invites WHERE created_by = ? AND created_at >= ?').get(userId, getWeekStart()).n;
    const total = db().prepare('SELECT COUNT(*) AS n FROM invites WHERE created_by = ? AND used_by IS NOT NULL').get(userId).n;
    res.json({ invites, weeklyInvitesUsed: weekly, weeklyInvitesRemaining: Math.max(0, 5 - weekly), totalReferrals: total });
});

app.post('/api/invites', (req, res) => {
    const userId = req.user.id;
    const weekly = db().prepare('SELECT COUNT(*) AS n FROM invites WHERE created_by = ? AND created_at >= ?').get(userId, getWeekStart()).n;
    if (weekly >= 5) return res.status(429).json({ error: 'Weekly invite limit reached', remaining: 0 });

    let code = generateInviteCode();
    while (db().prepare('SELECT 1 FROM invites WHERE code = ?').get(code)) code = generateInviteCode();
    const expires = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    const { lastInsertRowid } = db().prepare('INSERT INTO invites (code, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)')
        .run(code, userId, nowIso(), expires);
    res.json({ invite: db().prepare('SELECT * FROM invites WHERE id = ?').get(lastInsertRowid), remaining: 4 - weekly });
});

app.get('/api/users/:userId/referrer', (req, res) => {
    const u = db().prepare('SELECT referred_by FROM users WHERE id = ?').get(req.params.userId);
    if (!u?.referred_by) return res.json({ referrer: null });
    res.json({ referrer: db().prepare('SELECT id, username FROM users WHERE id = ?').get(u.referred_by) });
});

app.get('/api/users/:userId/referrals', (req, res) => {
    const referrals = db().prepare(`SELECT id, username, join_date FROM users WHERE referred_by = ?
        AND verification_status = 'verified' ORDER BY created_at DESC`).all(req.params.userId);
    res.json({ referrals, count: referrals.length });
});

// ============ NETS (AUDIO ROOMS) ============

function netFor(req, res) {
    const net = db().prepare('SELECT * FROM nets WHERE id = ?').get(req.params.id || req.params.netId);
    if (!net) { res.status(404).json({ error: 'Net not found' }); return null; }
    if (!matchesAudience(req.profile, net.audience)) {
        res.status(403).json({ error: 'This net is limited to ' + describeAudience(net.audience) });
        return null;
    }
    return net;
}

function participantOf(netId, userId) {
    return db().prepare('SELECT * FROM net_participants WHERE net_id = ? AND user_id = ? AND left_at IS NULL').get(netId, userId);
}

function isHost(netId, userId) {
    const p = participantOf(netId, userId);
    return !!p && ['host', 'co-host'].includes(p.role);
}

app.get('/api/nets', (req, res) => {
    const status = ['live', 'ended', 'scheduled'].includes(req.query.status) ? req.query.status : 'live';
    const nets = db().prepare(`SELECT n.*, u.username as host_username, u.rank_title as host_rank,
        (SELECT COUNT(*) FROM net_participants WHERE net_id = n.id AND left_at IS NULL) as participant_count,
        (SELECT COUNT(*) FROM net_participants WHERE net_id = n.id AND role IN ('speaker', 'co-host', 'host') AND left_at IS NULL) as speaker_count
        FROM nets n JOIN users u ON n.host_id = u.id WHERE n.status = ? ORDER BY n.started_at DESC`).all(status);
    res.json(nets.filter(n => matchesAudience(req.profile, n.audience)).map(withAudienceLabel));
});

app.post('/api/nets', (req, res) => {
    const name = String(req.body.name || '').trim().toUpperCase().replace(/\s+/g, '_').slice(0, 60);
    const description = String(req.body.description || '').slice(0, 280) || null;
    if (!name) return res.status(400).json({ error: 'Net name is required' });

    let audience;
    try { audience = normalizeAudience(req.body.audience); } catch (e) { return res.status(400).json({ error: e.message }); }
    if (!matchesAudience(req.profile, audience)) {
        return res.status(403).json({ error: 'You can only host nets for groups you belong to' });
    }

    const { lastInsertRowid: netId } = db().prepare(`INSERT INTO nets (name, description, host_id, status, started_at, audience)
        VALUES (?, ?, ?, 'live', ?, ?)`).run(name, description, req.user.id, nowIso(), audience ? JSON.stringify(audience) : null);
    db().prepare(`INSERT INTO net_participants (net_id, user_id, role, is_muted) VALUES (?, ?, 'host', 0)`).run(netId, req.user.id);

    const net = withAudienceLabel(db().prepare(`SELECT n.*, u.username as host_username FROM nets n
        JOIN users u ON n.host_id = u.id WHERE n.id = ?`).get(netId));
    broadcastToNetAudience(net, 'net:created', net);
    res.json(net);
});

app.get('/api/nets/:id', (req, res) => {
    if (!netFor(req, res)) return;
    const net = db().prepare(`SELECT n.*, u.username as host_username, u.rank_title as host_rank FROM nets n
        JOIN users u ON n.host_id = u.id WHERE n.id = ?`).get(req.params.id);

    const participants = db().prepare(`SELECT np.*, u.username, u.rank_code, u.rank_title FROM net_participants np
        JOIN users u ON np.user_id = u.id WHERE np.net_id = ? AND np.left_at IS NULL
        ORDER BY CASE np.role WHEN 'host' THEN 1 WHEN 'co-host' THEN 2 WHEN 'speaker' THEN 3 ELSE 4 END`).all(net.id);
    const pendingRequests = db().prepare(`SELECT sr.*, u.username FROM speak_requests sr JOIN users u ON sr.user_id = u.id
        WHERE sr.net_id = ? AND sr.status = 'pending'`).all(net.id);

    res.json({
        ...withAudienceLabel(net),
        participants,
        pendingRequests,
        speakerCount: participants.filter(p => ['host', 'co-host', 'speaker'].includes(p.role)).length,
        listenerCount: participants.filter(p => p.role === 'listener').length,
    });
});

app.post('/api/nets/:id/join', (req, res) => {
    const net = netFor(req, res);
    if (!net) return;
    if (net.status !== 'live') return res.status(400).json({ error: 'Net has ended' });
    const userId = req.user.id;

    const existing = participantOf(net.id, userId);
    if (existing) return res.json({ success: true, participant: existing, message: 'Already in net' });

    const isOriginalHost = net.host_id === userId;
    const role = isOriginalHost ? 'host' : 'listener';
    const previous = db().prepare('SELECT 1 FROM net_participants WHERE net_id = ? AND user_id = ?').get(net.id, userId);
    if (previous) {
        db().prepare(`UPDATE net_participants SET left_at = NULL, joined_at = ?, role = ?, is_muted = ? WHERE net_id = ? AND user_id = ?`)
            .run(nowIso(), role, isOriginalHost ? 0 : 1, net.id, userId);
    } else {
        db().prepare('INSERT INTO net_participants (net_id, user_id, role, is_muted) VALUES (?, ?, ?, ?)')
            .run(net.id, userId, role, isOriginalHost ? 0 : 1);
    }

    const participant = db().prepare(`SELECT np.*, u.username FROM net_participants np JOIN users u ON np.user_id = u.id
        WHERE np.net_id = ? AND np.user_id = ?`).get(net.id, userId);
    broadcastToNet(net.id, 'net:participant:join', participant);
    res.json({ success: true, participant, hostReclaimed: isOriginalHost });
});

app.post('/api/nets/:id/leave', (req, res) => {
    const netId = parseInt(req.params.id);
    db().prepare('UPDATE net_participants SET left_at = ? WHERE net_id = ? AND user_id = ?').run(nowIso(), netId, req.user.id);
    broadcastToNet(netId, 'net:participant:leave', { userId: req.user.id });
    res.json({ success: true });
});

app.post('/api/nets/:id/end', (req, res) => {
    const net = netFor(req, res);
    if (!net) return;
    if (!isHost(net.id, req.user.id) && net.host_id !== req.user.id) {
        return res.status(403).json({ error: 'Only hosts can end the net' });
    }
    db().prepare(`UPDATE nets SET status = 'ended', ended_at = ? WHERE id = ?`).run(nowIso(), net.id);
    db().prepare('UPDATE net_participants SET left_at = ? WHERE net_id = ? AND left_at IS NULL').run(nowIso(), net.id);
    cfVoice.endRoom(net.id).catch(err => console.error('Voice room end error:', err));
    broadcastToNetAudience(net, 'net:ended', { netId: net.id });
    res.json({ success: true });
});

app.post('/api/nets/:id/invite-cohost', (req, res) => {
    const netId = parseInt(req.params.id);
    const net = db().prepare('SELECT * FROM nets WHERE id = ? AND host_id = ?').get(netId, req.user.id);
    if (!net) return res.status(403).json({ error: 'Only hosts can invite co-hosts' });
    const target = parseInt(req.body.targetUserId);
    if (!participantOf(netId, target)) return res.status(400).json({ error: 'That member is not in the net' });
    db().prepare(`UPDATE net_participants SET role = 'co-host', is_muted = 0 WHERE net_id = ? AND user_id = ?`).run(netId, target);
    cfVoice.updateRole(netId, target, 'co-host');
    broadcastToNet(netId, 'net:participant:role', { userId: target, role: 'co-host', isMuted: false });
    res.json({ success: true });
});

app.post('/api/nets/:id/request-speak', (req, res) => {
    const netId = parseInt(req.params.id);
    if (!participantOf(netId, req.user.id)) return res.status(403).json({ error: 'Join the net first' });
    const existing = db().prepare(`SELECT * FROM speak_requests WHERE net_id = ? AND user_id = ? AND status = 'pending'`).get(netId, req.user.id);
    if (existing) return res.json({ success: true, request: existing, message: 'Request already pending' });

    const { lastInsertRowid } = db().prepare(`INSERT INTO speak_requests (net_id, user_id, status) VALUES (?, ?, 'pending')`).run(netId, req.user.id);
    const request = db().prepare(`SELECT sr.*, u.username FROM speak_requests sr JOIN users u ON sr.user_id = u.id WHERE sr.id = ?`)
        .get(lastInsertRowid);
    broadcastToNet(netId, 'net:request:new', request);
    res.json({ success: true, request });
});

app.get('/api/nets/:id/speak-requests', (req, res) => {
    const netId = parseInt(req.params.id);
    if (!isHost(netId, req.user.id)) return res.status(403).json({ error: 'Hosts only' });
    res.json(db().prepare(`SELECT sr.*, u.username, u.rank_title FROM speak_requests sr JOIN users u ON sr.user_id = u.id
        WHERE sr.net_id = ? AND sr.status = 'pending' ORDER BY sr.requested_at ASC`).all(netId));
});

app.post('/api/nets/:id/approve-speaker', (req, res) => {
    const netId = parseInt(req.params.id);
    if (!isHost(netId, req.user.id)) return res.status(403).json({ error: 'Only hosts can approve speakers' });
    const target = parseInt(req.body.targetUserId);
    if (!participantOf(netId, target)) return res.status(400).json({ error: 'That member is not in the net' });

    const speakers = db().prepare(`SELECT COUNT(*) AS n FROM net_participants WHERE net_id = ?
        AND role IN ('host', 'co-host', 'speaker') AND left_at IS NULL`).get(netId).n;
    if (speakers >= 10) return res.status(400).json({ error: 'Maximum 10 speakers allowed. Demote someone first.' });

    db().prepare(`UPDATE speak_requests SET status = 'approved', resolved_at = ?, resolved_by = ? WHERE id = ? AND net_id = ?`)
        .run(nowIso(), req.user.id, req.body.requestId, netId);
    db().prepare(`UPDATE net_participants SET role = 'speaker', is_muted = 0 WHERE net_id = ? AND user_id = ?`).run(netId, target);
    cfVoice.updateRole(netId, target, 'speaker');
    broadcastToNet(netId, 'net:participant:role', { userId: target, role: 'speaker', isMuted: false });
    res.json({ success: true });
});

app.post('/api/nets/:id/deny-speaker', (req, res) => {
    const netId = parseInt(req.params.id);
    if (!isHost(netId, req.user.id)) return res.status(403).json({ error: 'Only hosts can deny speakers' });
    db().prepare(`UPDATE speak_requests SET status = 'denied', resolved_at = ?, resolved_by = ? WHERE id = ? AND net_id = ?`)
        .run(nowIso(), req.user.id, req.body.requestId, netId);
    broadcastToNet(netId, 'net:request:denied', { requestId: req.body.requestId });
    res.json({ success: true });
});

app.post('/api/nets/:id/demote-speaker', (req, res) => {
    const netId = parseInt(req.params.id);
    if (!isHost(netId, req.user.id)) return res.status(403).json({ error: 'Only hosts can demote speakers' });
    const target = parseInt(req.body.targetUserId);
    const net = db().prepare('SELECT host_id FROM nets WHERE id = ?').get(netId);
    if (net?.host_id === target) return res.status(400).json({ error: 'Cannot demote the host' });

    db().prepare(`UPDATE net_participants SET role = 'listener', is_muted = 1 WHERE net_id = ? AND user_id = ?`).run(netId, target);
    const change = cfVoice.updateRole(netId, target, 'listener');
    if (change?.removedTrack) broadcastToNet(netId, 'voice:track:removed', { trackName: change.removedTrack, userId: target });
    broadcastToNet(netId, 'net:participant:role', { userId: target, role: 'listener', isMuted: true });
    res.json({ success: true });
});

app.post('/api/nets/:id/toggle-mute', (req, res) => {
    const netId = parseInt(req.params.id);
    const p = participantOf(netId, req.user.id);
    if (!p || p.role === 'listener') return res.status(403).json({ error: 'Only speakers can toggle mute' });
    const muted = p.is_muted ? 0 : 1;
    db().prepare('UPDATE net_participants SET is_muted = ? WHERE net_id = ? AND user_id = ?').run(muted, netId, req.user.id);
    cfVoice.setMuted(netId, req.user.id, Boolean(muted));
    broadcastToNet(netId, 'net:participant:mute', { userId: req.user.id, isMuted: Boolean(muted) });
    res.json({ success: true, is_muted: muted });
});

app.get('/api/nets/:id/messages', (req, res) => {
    if (!netFor(req, res)) return;
    const limit = Math.min(parseInt(req.query.limit) || 100, 300);
    res.json(db().prepare(`SELECT nm.*, u.username, u.rank_title FROM net_messages nm JOIN users u ON nm.user_id = u.id
        WHERE nm.net_id = ? ORDER BY nm.timestamp ASC LIMIT ?`).all(req.params.id, limit));
});

app.post('/api/nets/:id/messages', (req, res) => {
    const netId = parseInt(req.params.id);
    if (!participantOf(netId, req.user.id)) return res.status(403).json({ error: 'Must be in net to send messages' });
    const content = String(req.body.content || '').trim().slice(0, 1000);
    if (!content) return res.status(400).json({ error: 'Message is empty' });
    const { lastInsertRowid } = db().prepare('INSERT INTO net_messages (net_id, user_id, content, timestamp) VALUES (?, ?, ?, ?)')
        .run(netId, req.user.id, content, nowIso());
    const message = db().prepare(`SELECT nm.*, u.username, u.rank_title FROM net_messages nm JOIN users u ON nm.user_id = u.id WHERE nm.id = ?`)
        .get(lastInsertRowid);
    broadcastToNet(netId, 'net:message', message);
    res.json(message);
});

// ============ CLOUDFLARE VOICE ============
// Roles always come from the database, never from the request.

app.post('/api/voice/:netId/join', async (req, res) => {
    if (!cfVoice.isEnabled()) return res.status(503).json({ error: 'Voice not configured' });
    const net = netFor(req, res);
    if (!net) return;
    const p = participantOf(net.id, req.user.id);
    if (!p) return res.status(403).json({ error: 'Join the net first' });
    try {
        res.json(await cfVoice.joinRoom(net.id, req.user.id, req.user.username, p.role));
    } catch (error) {
        console.error('Voice join error:', error);
        res.status(500).json({ error: 'Failed to join voice room' });
    }
});

function voiceParticipant(req, res) {
    if (!netFor(req, res)) return null;
    const room = cfVoice.getRoom(req.params.netId);
    const participant = room.participants.get(String(req.user.id));
    if (!participant) { res.status(404).json({ error: 'Not in voice room' }); return null; }
    return participant;
}

app.post('/api/voice/:netId/publish-track', async (req, res) => {
    const participant = voiceParticipant(req, res);
    if (!participant) return;
    if (!['host', 'co-host', 'speaker'].includes(participant.role)) {
        return res.status(403).json({ error: 'Only speakers can publish audio' });
    }
    const { trackName, sessionDescription, mid } = req.body;
    try {
        const result = await cfVoice.pushTrack(participant.sessionId, { sessionDescription, trackName, mid });
        const trackInfo = await cfVoice.onTrackPublished(req.params.netId, req.user.id, trackName);
        if (trackInfo) broadcastToNet(req.params.netId, 'voice:track:new', trackInfo);
        res.json(result);
    } catch (error) {
        console.error('Voice publish-track error:', error);
        res.status(500).json({ error: 'Failed to publish track' });
    }
});

app.post('/api/voice/:netId/pull', async (req, res) => {
    const participant = voiceParticipant(req, res);
    if (!participant) return;
    const tracks = Array.isArray(req.body.tracks) ? req.body.tracks : [];
    try {
        const result = await cfVoice.pullTracks(participant.sessionId, tracks);
        tracks.forEach(t => { if (!participant.pulledTracks.includes(t.trackName)) participant.pulledTracks.push(t.trackName); });
        res.json(result);
    } catch (error) {
        console.error('Voice pull error:', error);
        res.status(500).json({ error: 'Failed to pull tracks' });
    }
});

app.post('/api/voice/:netId/renegotiate', async (req, res) => {
    const participant = voiceParticipant(req, res);
    if (!participant) return;
    try {
        res.json(await cfVoice.sendAnswer(participant.sessionId, req.body.sessionDescription?.sdp));
    } catch (error) {
        console.error('Voice renegotiate error:', error);
        res.status(500).json({ error: 'Failed to renegotiate' });
    }
});

app.post('/api/voice/:netId/leave', async (req, res) => {
    try {
        const result = await cfVoice.leaveRoom(req.params.netId, req.user.id);
        if (result.removedTrack) {
            broadcastToNet(req.params.netId, 'voice:track:removed', { trackName: result.removedTrack, userId: req.user.id });
        }
        res.json({ ok: true });
    } catch (error) {
        console.error('Voice leave error:', error);
        res.status(500).json({ error: 'Failed to leave voice room' });
    }
});

if (!isProduction) {
    app.get('/api/voice/:netId/state', (req, res) => {
        res.json(cfVoice.getRoomState(req.params.netId) || { error: 'No active voice room' });
    });
}

// ============ MAP ============
// Placeholder points until members can share a location; empty in production.

app.get('/api/locations/map', (req, res) => {
    const locations = SEED_DEMO ? [
        { lat: 38.9072, lng: -77.0369, callsign: 'COL_HAYES_R', city: 'Washington DC', country: 'USA' },
        { lat: 33.7490, lng: -84.3880, callsign: 'MAJ_CHEN_L', city: 'Atlanta', country: 'USA' },
        { lat: 32.7767, lng: -96.7970, callsign: 'SGTMAJ_RODRIGUEZ', city: 'Dallas', country: 'USA' },
        { lat: 36.1627, lng: -86.7816, callsign: 'LCDR_PATEL_K', city: 'Nashville', country: 'USA' },
        { lat: 47.6062, lng: -122.3321, callsign: 'CPT_WILLIAMS_M', city: 'Seattle', country: 'USA' },
        { lat: 21.3069, lng: -157.8583, callsign: 'PO2_CHEN_K', city: 'Honolulu', country: 'USA' },
    ] : [];
    res.json({
        locations,
        stats: {
            members: locations.length,
            cities: new Set(locations.map(l => l.city)).size,
            countries: new Set(locations.map(l => l.country)).size,
        },
    });
});

// ============ CRYPTO FEATURES (FEATURE_CRYPTO=true) ============
// Wallet, USDC dues, treasury, points. Kept for later; all stubs today.

if (FEATURE_CRYPTO) {
    app.get('/api/treasury', (req, res) => {
        res.json(db().prepare('SELECT * FROM treasury WHERE id = 1').get() || {});
    });
    app.get('/api/network-health', (req, res) => {
        const n = db().prepare("SELECT COUNT(*) AS n FROM users WHERE verification_status = 'verified'").get().n;
        res.json({ activeMembers: n, newThisMonth: 0, churned: 0, reclaimed: 0, churnRate: '0%', reclaimRate: '0%' });
    });
    app.get('/api/leaderboard', (req, res) => {
        const limit = Math.min(parseInt(req.query.limit) || 20, 100);
        const rows = db().prepare(`SELECT id, username, stake_percentage, is_online FROM users
            WHERE verification_status = 'verified' ORDER BY stake_percentage DESC LIMIT ?`).all(limit);
        res.json({ leaderboard: rows.map((u, i) => ({ rank: i + 1, callsign: u.username, points: Math.floor((u.stake_percentage || 0) * 1000), isOnline: u.is_online === 1 })) });
    });
    app.get('/api/points/multipliers', (req, res) => res.json({ memberCount: 0, currentTier: 'STANDARD', tiers: [], basePoints: {} }));
    app.get('/api/membership/:userId', (req, res) => res.json({ status: 'active', autoRenew: false, monthlyAmount: 10 }));
    app.post('/api/membership/enable-dues', (req, res) => res.json({ success: true }));
    app.post('/api/membership/disable-dues', (req, res) => res.json({ success: true }));
    app.post('/api/donations', (req, res) => res.json({ success: true }));
}

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// SPA fallback
app.get('/{*path}', (req, res) => {
    res.sendFile(path.join(staticDir, 'index.html'));
});

// Delete accounts nobody has signed in to for DORMANT_MONTHS. Runs at boot and daily.
async function sweepDormantAccounts() {
    for (const user of account.findDormantUsers(db())) {
        await deleteAccount(user);
        console.log(`[account] deleted dormant user ${user.id}`);
    }
}
sweepDormantAccounts().catch(err => console.error('[account] dormant sweep failed:', err));
setInterval(() => sweepDormantAccounts().catch(err => console.error('[account] dormant sweep failed:', err)), 24 * 3600 * 1000).unref();

server.listen(PORT, () => {
    console.log(`The O Club running on http://localhost:${PORT}`);
    console.log(`Auth: ${auth.AUTH_MODE} | VA verification: ${va.MODE} (${va.VA_ENV}) | crypto features: ${FEATURE_CRYPTO ? 'on' : 'off'}`);
});
