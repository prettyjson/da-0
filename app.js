import { initMap, updateMapMarkers, updateMapStats } from './map.js';
import {
    joinVoiceRoom, leaveVoiceRoom, toggleMuteState, getMuteState,
    onNewSpeaker, onSpeakerLeft, onPromotedToSpeaker, onDemotedToListener,
    checkVoiceConfig, isConnected, playJoinSound, playLeaveSound,
} from './voice.js';

// Global state
let currentUser = null;
let channelIdMap = {}; // Maps channel names to IDs
let appConfig = { authMode: 'dev', features: { crypto: false } };
let supabase = null;
let devToken = null;

// ============ API ============

async function authToken() {
    if (appConfig.authMode === 'supabase' && supabase) {
        const { data } = await supabase.auth.getSession();
        return data.session?.access_token || null;
    }
    return devToken;
}

async function authHeaders() {
    const token = await authToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
}
// voice.js uses this for its own requests
window.getAuthHeaders = authHeaders;

const API_BASE = '';
async function api(endpoint, options = {}) {
    const res = await fetch(`${API_BASE}${endpoint}`, {
        ...options,
        headers: { 'Content-Type': 'application/json', ...(await authHeaders()), ...options.headers },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(data.error || `Request failed (${res.status})`);
        err.status = res.status;
        err.data = data;
        throw err;
    }
    return data;
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Format currency
function formatCurrency(num) {
    return '$' + num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatLargeNumber(num) {
    return num.toLocaleString('en-US');
}

// ============ SCREENS ============

function showScreen(name) {
    document.getElementById('auth-screen').classList.toggle('hidden', name !== 'auth');
    document.getElementById('verification-screen').classList.toggle('hidden', name !== 'verify');
    document.getElementById('main-app').classList.toggle('active', name === 'app');
}

function showVerifyPanel(panel) {
    ['va-verify-panel', 'va-waitlist-panel'].forEach(id => {
        document.getElementById(id).classList.toggle('hidden', id !== panel);
    });
}

// ============ LOGIN (email code / Google via Supabase; dev login locally) ============

let pendingEmail = null;

function hideAllAuthForms() {
    ['wallet-login-form', 'otp-form'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.add('hidden');
    });
}

function showWalletLogin() {
    hideAllAuthForms();
    document.getElementById('wallet-login-form').classList.remove('hidden');
}

async function handleWalletLogin() {
    const email = document.getElementById('wallet-email').value.trim().toLowerCase();
    if (!email || !email.includes('@')) {
        showTerminalAlert('ERROR: Enter a valid email address');
        return;
    }

    if (appConfig.authMode === 'dev') {
        devToken = `dev:${email}`;
        localStorage.setItem('oclub_dev_token', devToken);
        await routeAfterLogin();
        return;
    }
    if (appConfig.authMode !== 'supabase') {
        showTerminalAlert('Sign-in is not configured on this server.');
        return;
    }

    const { error } = await supabase.auth.signInWithOtp({
        email,
        options: { shouldCreateUser: true, emailRedirectTo: window.location.origin },
    });
    if (error) {
        showTerminalAlert('ERROR: ' + error.message);
        return;
    }
    pendingEmail = email;
    hideAllAuthForms();
    document.getElementById('otp-form').classList.remove('hidden');
    document.getElementById('otp-email-display').textContent = email;
    document.getElementById('otp-code').focus();
}

async function handleVerifyOTP() {
    const token = document.getElementById('otp-code').value.trim();
    if (!token || !pendingEmail) return;
    const { error } = await supabase.auth.verifyOtp({ email: pendingEmail, token, type: 'email' });
    if (error) {
        showTerminalAlert('Invalid or expired code. Try again.');
        return;
    }
    await routeAfterLogin();
}

async function handleGoogleLogin() {
    if (appConfig.authMode !== 'supabase') {
        showTerminalAlert(appConfig.authMode === 'dev'
            ? 'Google sign-in needs Supabase. Locally, use the email field.'
            : 'Sign-in is not configured on this server.');
        return;
    }
    const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: window.location.origin },
    });
    if (error) showTerminalAlert('ERROR: ' + error.message);
}

// After sign-in: verified members enter, everyone else verifies with VA or waits.
async function routeAfterLogin() {
    let me;
    try {
        me = await api('/api/me');
    } catch (err) {
        if (err.status === 401) {
            devToken = null;
            localStorage.removeItem('oclub_dev_token');
            showScreen('auth');
            showWalletLogin();
            return;
        }
        showTerminalAlert('ERROR: ' + err.message);
        return;
    }
    currentUser = me;

    const pendingInvite = sessionStorage.getItem('pendingInviteCode');
    if (pendingInvite) {
        sessionStorage.removeItem('pendingInviteCode');
        api('/api/invites/use', { method: 'POST', body: JSON.stringify({ code: pendingInvite }) }).catch(() => {});
    }

    if (me.verification_status === 'verified') {
        showScreen('app');
        document.getElementById('current-user').textContent = me.username;
        await loadAllData();
        connectWebSocket();
        return;
    }

    showScreen('verify');
    if (me.verification_status === 'waitlist') {
        const reasons = {
            no_record: 'VA could not find a service record for your VA.gov account.',
            no_service_history: 'VA confirmed your account but returned no service history.',
        };
        document.getElementById('waitlist-reason').textContent = reasons[me.waitlist_reason] || 'VA did not return a service record.';
        showVerifyPanel('va-waitlist-panel');
    } else {
        showVerifyPanel('va-verify-panel');
    }
}

async function startVaVerification() {
    if (appConfig.vaMode === 'disabled') {
        showTerminalAlert('VA verification is not available yet. Please check back soon.');
        return;
    }
    try {
        const { url } = await api('/api/va/start', { method: 'POST' });
        window.location.href = url;
    } catch (err) {
        showTerminalAlert('ERROR: ' + err.message);
    }
}

// VA.gov sends people back to /?va=<result>
function readVaResult() {
    const params = new URLSearchParams(window.location.search);
    const result = params.get('va');
    if (!result) return null;
    const reason = params.get('reason');
    params.delete('va');
    params.delete('reason');
    const qs = params.toString();
    window.history.replaceState({}, '', window.location.pathname + (qs ? `?${qs}` : ''));
    return { result, reason };
}

function announceVaResult(va) {
    if (!va) return;
    const messages = {
        verified: 'VA_VERIFICATION_COMPLETE. WELCOME TO THE CLUB.',
        waitlist: 'VA returned no service record. You are on the waitlist.',
        cancelled: 'VA sign-in was cancelled. Nothing was shared.',
    };
    const errors = {
        already_linked: 'That VA account is already linked to another member account.',
        expired: 'The verification link expired. Please start again.',
        browser_mismatch: 'Finish VA verification in the same browser you started it in.',
        va_unavailable: 'VA.gov could not be reached. Please try again shortly.',
    };
    if (va.result === 'error') {
        showTerminalAlert('VERIFICATION_FAILED: ' + (errors[va.reason] || 'Please try again.'));
    } else if (messages[va.result]) {
        showToast(messages[va.result]);
    }
}

async function initApp() {
    const va = readVaResult();
    try {
        appConfig = await api('/api/config');
    } catch {
        showTerminalAlert('ERROR: Server unreachable');
        return;
    }
    document.body.classList.toggle('no-crypto', !appConfig.features?.crypto);
    if (appConfig.authMode === 'dev') {
        document.getElementById('dev-auth-note').classList.remove('hidden');
    }

    let signedIn = false;
    if (appConfig.authMode === 'supabase') {
        const { createClient } = await import('@supabase/supabase-js');
        supabase = createClient(appConfig.supabaseUrl, appConfig.supabaseAnonKey);
        const { data } = await supabase.auth.getSession(); // also completes magic-link / OAuth returns
        signedIn = !!data.session;
    } else if (appConfig.authMode === 'dev') {
        devToken = localStorage.getItem('oclub_dev_token');
        signedIn = !!devToken;
    }

    if (signedIn) {
        await routeAfterLogin();
    } else {
        showScreen('auth');
        showWalletLogin();
    }
    announceVaResult(va);
}

document.addEventListener('DOMContentLoaded', initApp);

async function logout() {
    if (!(await showTerminalConfirm('Are you sure you want to logout?'))) return;
    try { await api('/api/me/logout', { method: 'POST' }); } catch { /* ignore */ }
    await signOutLocally();
}

async function signOutLocally() {
    if (supabase) await supabase.auth.signOut().catch(() => {});
    devToken = null;
    localStorage.removeItem('oclub_dev_token');
    currentUser = null;
    if (ws) { wsReconnectAttempts = WS_MAX_RECONNECT_ATTEMPTS; ws.close(); }
    document.getElementById('profile-popup').classList.remove('show');
    showScreen('auth');
    showWalletLogin();
}

// Permanent deletion of the account and everything in it (see /privacy).
async function deleteMyAccount() {
    const ok = await showTerminalConfirm(
        'PERMANENTLY DELETE YOUR ACCOUNT? This removes your service record, messages, images, direct messages, ' +
        'nets you hosted and your sign-in. It cannot be undone.');
    if (!ok) return;
    try {
        const result = await api('/api/me', { method: 'DELETE', body: JSON.stringify({ confirm: 'DELETE' }) });
        await signOutLocally();
        showTerminalAlert(result.signInDeleted
            ? 'ACCOUNT_DELETED. All of your data has been removed.'
            : 'ACCOUNT_DELETED. Your data was removed, but we could not remove your sign-in. Email us and we will finish within 45 days.');
    } catch (err) {
        showTerminalAlert('ERROR: ' + err.message);
    }
}

// Load all data from APIs. One failing panel should not blank the rest.
async function loadAllData() {
    const loaders = [
        loadNetworkStats, loadMembers, loadChannels, loadNets,
        loadNetsInOverview, loadUserProfile, loadNetworkMap,
    ];
    if (appConfig.features?.crypto) loaders.push(loadTreasury, loadLeaderboard, loadMultipliers);
    const results = await Promise.allSettled(loaders.map(fn => fn()));
    results.forEach((r, i) => { if (r.status === 'rejected') console.error(`${loaders[i].name} failed:`, r.reason); });
}

// Load world map with member locations
async function loadNetworkMap() {
    try {
        initMap('network-map');
        const data = await api('/api/locations/map');
        if (data.locations) {
            updateMapMarkers(data.locations);
        }
        if (data.stats) {
            updateMapStats(data.stats);
        }
    } catch (err) {
        // Map is non-critical, just init empty
        initMap('network-map');
    }
}

// Load network stats
async function loadNetworkStats() {
    try {
        const stats = await api('/api/stats');

        const totalEl = document.getElementById('stat-total-members');
        if (totalEl) totalEl.textContent = formatLargeNumber(stats.total_members || 0);

        const activeEl = document.getElementById('stat-active');
        if (activeEl) activeEl.textContent = formatLargeNumber(stats.active_nodes || 0);

        const netsEl = document.getElementById('stat-live-nets');
        if (netsEl) netsEl.textContent = formatLargeNumber(stats.live_nets || 0);

        const p = currentUser?.profile;
        const rankEl = document.getElementById('stat-user-rank');
        if (rankEl && p) rankEl.textContent = [p.rank_abbrev, p.branch_label].filter(Boolean).join(' · ').toUpperCase() || '--';

        const statusEl = document.getElementById('stat-membership-status');
        if (statusEl) statusEl.textContent = currentUser?.verification_status === 'verified' ? 'VA_VERIFIED' : 'PENDING';
    } catch (err) {
        console.error('Failed to load network stats:', err);
    }
}

// Load treasury data
async function loadTreasury() {
    try {
        const [treasury, health] = await Promise.all([
            api('/api/treasury'),
            api('/api/network-health'),
        ]);

        // Treasury balance
        const balanceEl = document.getElementById('treasury-balance');
        if (balanceEl) balanceEl.textContent = formatCurrency(treasury.balance || 0);

        const duesEl = document.getElementById('treasury-dues');
        if (duesEl) duesEl.textContent = formatCurrency(treasury.member_dues || 0);

        const donationsEl = document.getElementById('treasury-donations');
        if (donationsEl) donationsEl.textContent = formatCurrency(treasury.donations_total || 0);

        // Allocation percentages
        const mktEl = document.getElementById('treasury-marketing');
        if (mktEl) mktEl.textContent = (treasury.marketing_pct || 40) + '%';
        const hostEl = document.getElementById('treasury-hosting');
        if (hostEl) hostEl.textContent = (treasury.hosting_pct || 30) + '%';
        const resEl = document.getElementById('treasury-reserve');
        if (resEl) resEl.textContent = (treasury.reserve_pct || 30) + '%';

        // Network health
        const activeEl = document.getElementById('health-active');
        if (activeEl) activeEl.textContent = formatLargeNumber(health.activeMembers || 0);
        const newEl = document.getElementById('health-new');
        if (newEl) newEl.textContent = health.newThisMonth || 0;
        const churnedEl = document.getElementById('health-churned');
        if (churnedEl) churnedEl.textContent = health.churned || 0;
        const reclaimedEl = document.getElementById('health-reclaimed');
        if (reclaimedEl) reclaimedEl.textContent = health.reclaimed || 0;
        const churnRateEl = document.getElementById('health-churn-rate');
        if (churnRateEl) churnRateEl.textContent = health.churnRate || '0%';
        const reclaimRateEl = document.getElementById('health-reclaim-rate');
        if (reclaimRateEl) reclaimRateEl.textContent = health.reclaimRate || '0%';
    } catch (err) {
        console.error('Failed to load treasury:', err);
    }
}

// Load leaderboard
async function loadLeaderboard() {
    try {
        const data = await api('/api/leaderboard?limit=6');
        const rows = data.leaderboard || [];
        const container = document.getElementById('leaderboard-rows');
        if (!container) return;

        container.innerHTML = '';

        rows.forEach(member => {
            const row = document.createElement('div');
            row.className = 'table-row';
            row.innerHTML = `
                <div class="table-cell rank">${String(member.rank).padStart(3, '0')}</div>
                <div class="table-cell">${member.callsign}</div>
                <div class="table-cell">${member.unit || 'N/A'}</div>
                <div class="table-cell percentage">${formatLargeNumber(member.points)}</div>
                <div class="table-cell ${member.isOnline ? 'error-text' : ''}" style="${!member.isOnline ? 'color: #666;' : ''}">${member.isOnline ? '●' : '○'}</div>
            `;
            container.appendChild(row);
        });

        // Show current user's position
        if (currentUser) {
            const rankDisplay = document.getElementById('user-rank-display');
            if (rankDisplay) {
                rankDisplay.textContent = `YOUR POSITION: #${currentUser.rank || '?'} of ${rows.length}`;
            }
        }
    } catch (err) {
        console.error('Failed to load leaderboard:', err);
    }
}

// Load multiplier breakdown (publicly visible)
async function loadMultipliers() {
    try {
        const data = await api('/api/points/multipliers');
        const container = document.getElementById('multiplier-table');
        const badge = document.getElementById('current-tier-badge');
        if (!container) return;

        if (badge) {
            badge.textContent = `${data.memberCount} MEMBERS | ${data.currentTier} ACTIVE`;
        }

        const actions = Object.keys(data.basePoints);
        const actionLabels = {
            accepted_into_network: 'ACCEPTED INTO NETWORK',
            monthly_dues: 'MONTHLY DUES ($10)',
            donation_per_dollar: 'DONATION (PER $1)',
            referral_accepted: 'REFERRAL (ACCEPTED)',
            profile_complete: 'PROFILE COMPLETE',
            first_chat_message: 'FIRST CHAT MESSAGE',
        };

        let html = '<table><thead><tr><th>ACTION</th><th>BASE</th>';
        data.tiers.forEach(tier => {
            const label = tier.name.replace('_', ' ');
            html += `<th class="${tier.isActive ? 'tier-active' : 'tier-inactive'}">${label}${tier.isActive ? ' ◄' : ''}</th>`;
        });
        html += '</tr></thead><tbody>';

        actions.forEach(action => {
            const base = data.basePoints[action];
            html += `<tr><td>${actionLabels[action] || action}</td><td>${base}</td>`;
            data.tiers.forEach(tier => {
                const mult = tier.multipliers[action];
                const pts = Math.floor(base * mult);
                const cls = tier.isActive ? 'tier-active multiplier-value' : 'tier-inactive';
                html += `<td class="${cls}">${mult}x (${formatLargeNumber(pts)})</td>`;
            });
            html += '</tr>';
        });

        html += '</tbody></table>';
        container.innerHTML = html;
    } catch (err) {
        console.error('Failed to load multipliers:', err);
    }
}

// Load members
async function loadMembers() {
    try {
        const { members } = await api('/api/members?limit=100');
        const container = document.getElementById('members-directory-rows');
        if (!container) return;

        container.innerHTML = '';

        members.forEach(member => {
            const p = member.profile || {};
            const row = document.createElement('div');
            row.className = 'table-row';
            row.style.cursor = 'pointer';
            row.onclick = () => showMemberProfile(member.id);
            const tags = [p.combat ? 'COMBAT' : null, p.retired ? 'RETIRED' : null, p.currently_serving ? 'SERVING' : null]
                .filter(Boolean).map(t => `<span class="member-tag">${t}</span>`).join(' ');
            row.innerHTML = `
                <div class="table-cell rank">${escapeHtml(p.rank_abbrev || '--')}</div>
                <div class="table-cell">${escapeHtml(member.username)}</div>
                <div class="table-cell">${escapeHtml((p.branch_label || '--').toUpperCase())}</div>
                <div class="table-cell">${escapeHtml(serviceYears(p))} ${tags}</div>
                <div class="table-cell ${member.is_online ? 'error-text' : ''}" style="${!member.is_online ? 'color: #666;' : ''}">${member.is_online ? '●' : '○'}</div>
            `;
            container.appendChild(row);
        });
    } catch (err) {
        console.error('Failed to load members:', err);
    }
}

// Load channels
let channelsById = {};

async function loadChannels() {
    const channels = await api('/api/channels');
    channelsById = Object.fromEntries(channels.map(c => [c.id, c]));
    const chatList = document.querySelector('.chat-list');

    chatList.innerHTML = `
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
            <div style="font-weight: bold; color: #00ff41;">CHANNELS</div>
            <button onclick="openCreateChannelModal()" style="font-size: 9px; padding: 2px 6px; background: rgba(0, 255, 65, 0.1); border: 1px solid #00ff41; color: #00ff41; cursor: pointer;">+ NEW</button>
        </div>
    `;

    const regularChannels = channels.filter(c => c.type === 'channel');
    const dmChannels = channels.filter(c => c.type === 'dm');

    regularChannels.forEach((channel, index) => {
        channelIdMap[channel.name.toLowerCase()] = channel.id;
        const room = document.createElement('div');
        room.className = `chat-room${index === 0 ? ' active' : ''}`;
        room.onclick = () => switchChannel(channel.id, channel.name);
        room.title = channel.audience_label;
        room.innerHTML = `
            <span style="margin-right: 8px;">${channel.audience ? '🔒' : '#'}</span>
            <span>${escapeHtml(channel.name)}</span>
        `;
        chatList.appendChild(room);
    });

    const dmHeader = document.createElement('div');
    dmHeader.innerHTML = `
        <div style="display: flex; justify-content: space-between; align-items: center; margin: 15px 0 10px 0;">
            <div style="font-weight: bold; color: #00ff41;">DIRECT_MSG</div>
            <button onclick="openNewDMModal()" style="font-size: 9px; padding: 2px 6px; background: rgba(0, 255, 65, 0.1); border: 1px solid #00ff41; color: #00ff41; cursor: pointer;">+ NEW</button>
        </div>
    `;
    chatList.appendChild(dmHeader);

    dmChannels.forEach(channel => {
        channelIdMap[channel.name.toLowerCase()] = channel.id;
        const displayName = channel.name.replace('DM_', '');
        const room = document.createElement('div');
        room.className = 'chat-room';
        room.onclick = () => switchChannel(channel.id, displayName, true);
        room.innerHTML = `
            <span style="margin-right: 8px;">@</span>
            <span>${escapeHtml(displayName)}</span>
        `;
        chatList.appendChild(room);
    });

    // Load first channel messages
    if (regularChannels.length > 0) {
        await loadMessages(regularChannels[0].id, regularChannels[0].name);
    }
}

let currentChannelId = null;
let messagesMap = new Map(); // Store messages by ID for quick lookup

async function switchChannel(channelId, channelName, isDM = false) {
    const rooms = document.querySelectorAll('.chat-room');
    rooms.forEach(room => room.classList.remove('active'));
    event.target.closest('.chat-room').classList.add('active');

    // Clear reply and image state when switching channels
    cancelReply();
    cancelImage();

    currentChannelId = channelId;
    await loadMessages(channelId, channelName, isDM);
}

let replyToMessageId = null;
let replyToUsername = null;
let selectedImageData = null;

async function loadMessages(channelId, channelName, isDM = false) {
    currentChannelId = channelId;
    const messages = await api(`/api/channels/${channelId}/messages`);

    const chatHeader = document.getElementById('chat-header');
    const chatMessages = document.getElementById('chat-messages');

    const channelInfo = channelsById[channelId];
    const audience = channelInfo?.audience ? ` · ${channelInfo.audience_label}` : '';
    chatHeader.textContent = isDM ? `DM: ${channelName}` : `#${channelName}${audience}`;
    chatMessages.innerHTML = '';

    messages.forEach(msg => {
        appendMessage(msg, chatMessages);
    });

    chatMessages.scrollTop = chatMessages.scrollHeight;
}

let contextMenuData = { messageId: null, username: null, content: null };

function appendMessage(msg, container) {
    // Store message in map for quick lookup
    messagesMap.set(msg.id, msg);

    const timestamp = new Date(msg.timestamp);
    const timeStr = `[${String(timestamp.getHours()).padStart(2, '0')}${String(timestamp.getMinutes()).padStart(2, '0')}]`;

    const messageDiv = document.createElement('div');
    messageDiv.className = 'message';
    messageDiv.dataset.messageId = msg.id;
    messageDiv.dataset.username = msg.username;
    messageDiv.dataset.content = msg.content || '';

    let replyHTML = '';
    if (msg.reply_to_id) {
        const replyToMsg = messagesMap.get(msg.reply_to_id);
        const replyUsername = replyToMsg ? replyToMsg.username : 'Unknown';
        const replyPreview = replyToMsg ? (replyToMsg.content || '[Image]').substring(0, 50) : 'Message not found';
        replyHTML = `
            <div onclick="scrollToMessage('${msg.reply_to_id}')" style="padding: 4px 8px; margin-bottom: 4px; border-left: 2px solid #00ff41; background: rgba(0, 255, 65, 0.05); font-size: 9px; cursor: pointer;"
                 onmouseover="this.style.background='rgba(0, 255, 65, 0.1)'"
                 onmouseout="this.style.background='rgba(0, 255, 65, 0.05)'">
                <div style="color: #888;">↩ Replying to <span style="color: #ffaa00;">${replyUsername}</span></div>
                <div style="color: #666; margin-top: 2px;">${replyPreview}</div>
            </div>
        `;
    }

    let imageHTML = '';
    if (msg.attachment_url && msg.attachment_type && msg.attachment_type.startsWith('image/')) {
        imageHTML = `
            <div style="margin-top: 8px;">
                <img src="${msg.attachment_url}" style="max-width: 300px; max-height: 300px; border: 1px solid #00ff41; cursor: pointer;" onclick="window.open('${msg.attachment_url}', '_blank')" />
            </div>
        `;
    }

    messageDiv.innerHTML = `
        <div class="message-header">
            <span>${msg.username}</span>
            <span class="timestamp">${timeStr}</span>
        </div>
        ${replyHTML}
        <div>${escapeHtml(msg.content || '')}</div>
        ${imageHTML}
        <div class="message-reactions" id="reactions-${msg.id}"></div>
    `;

    // Add right-click handler
    messageDiv.addEventListener('contextmenu', function(e) {
        e.preventDefault();
        showContextMenu(e, msg.id, msg.username, msg.content || '');
    });

    // Add long-press handler for mobile
    let pressTimer;
    messageDiv.addEventListener('touchstart', function(e) {
        pressTimer = setTimeout(function() {
            const touch = e.touches[0];
            showContextMenu({ clientX: touch.clientX, clientY: touch.clientY }, msg.id, msg.username, msg.content || '');
        }, 500);
    });

    messageDiv.addEventListener('touchend', function() {
        clearTimeout(pressTimer);
    });

    messageDiv.addEventListener('touchmove', function() {
        clearTimeout(pressTimer);
    });

    if (!container) {
        container = document.getElementById('chat-messages');
    }
    container.appendChild(messageDiv);

    // Render reactions AFTER the message is in the DOM
    renderReactions(msg.id, msg.reactions || {});
}

async function sendMessage() {
    const input = document.getElementById('message-input');
    const message = input.value.trim();

    if ((message || selectedImageData) && currentChannelId && currentUser) {
        const payload = {
            userId: currentUser.id,
            content: message,
            replyToId: replyToMessageId,
            attachmentUrl: selectedImageData,
            attachmentType: selectedImageData ? 'image/jpeg' : null
        };

        await api(`/api/channels/${currentChannelId}/messages`, {
            method: 'POST',
            body: JSON.stringify(payload)
        });

        // Message will be broadcast via WebSocket - no need to manually append
        input.value = '';
        cancelReply();
        cancelImage();
    }
}

// Add Enter key and paste support to message input
document.addEventListener('DOMContentLoaded', function() {
    const messageInput = document.getElementById('message-input');

    // Enter key to send message
    messageInput.addEventListener('keydown', function(e) {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendMessage();
        }
    });

    // Paste image support
    messageInput.addEventListener('paste', async function(e) {
        const items = e.clipboardData?.items;
        if (!items) return;

        for (let i = 0; i < items.length; i++) {
            const item = items[i];

            // Check if the item is an image
            if (item.type.startsWith('image/')) {
                e.preventDefault();

                const file = item.getAsFile();
                if (!file) continue;

                // Validate file size (20MB limit)
                if (file.size > 20 * 1024 * 1024) {
                    alert('Image too large. Maximum size is 20MB.');
                    return;
                }

                // Read the image as base64
                const reader = new FileReader();
                reader.onload = function(event) {
                    selectedImageData = event.target.result;

                    // Show preview
                    const preview = document.getElementById('image-preview');
                    const previewImg = document.getElementById('preview-img');
                    previewImg.src = selectedImageData;
                    preview.style.display = 'block';
                };
                reader.readAsDataURL(file);
                break;
            }
        }
    });
});

function setReplyTo(messageId, username, content) {
    replyToMessageId = messageId;
    replyToUsername = username;

    document.getElementById('reply-indicator').style.display = 'block';
    document.getElementById('reply-to-user').textContent = username;
    document.getElementById('reply-to-preview').textContent = content.substring(0, 50) + (content.length > 50 ? '...' : '');
    document.getElementById('message-input').focus();
}

function cancelReply() {
    replyToMessageId = null;
    replyToUsername = null;
    document.getElementById('reply-indicator').style.display = 'none';
}

function scrollToMessage(messageId) {
    const messageElement = document.querySelector(`[data-message-id="${messageId}"]`);
    if (messageElement) {
        messageElement.scrollIntoView({ behavior: 'smooth', block: 'center' });

        // Highlight the message briefly
        messageElement.style.background = 'rgba(0, 255, 65, 0.2)';
        setTimeout(() => {
            messageElement.style.background = '';
        }, 1500);
    }
}

// ============ MESSAGE REACTIONS ============
let currentReactionMessageId = null;

function renderReactions(messageId, reactions) {
    const container = document.getElementById(`reactions-${messageId}`);
    if (!container) return;

    container.innerHTML = '';

    // Render each reaction type
    if (reactions && Object.keys(reactions).length > 0) {
        Object.keys(reactions).forEach(emoji => {
            const reactionData = reactions[emoji];
            const userReacted = currentUser && reactionData.users.some(u => u.id === currentUser.id);

            const reactionEl = document.createElement('div');
            reactionEl.className = 'reaction-item' + (userReacted ? ' user-reacted' : '');
            reactionEl.innerHTML = `${emoji} <span style="color: #666;">${reactionData.count}</span>`;
            reactionEl.dataset.emoji = emoji;
            reactionEl.dataset.messageId = messageId;

            // Click to toggle reaction
            reactionEl.addEventListener('click', function(e) {
                e.stopPropagation();
                toggleReaction(messageId, emoji);
            });

            // Touch handling for mobile
            reactionEl.addEventListener('touchend', function(e) {
                e.preventDefault();
                e.stopPropagation();
                toggleReaction(messageId, emoji);
            });

            // Hover to show who reacted (desktop only)
            reactionEl.addEventListener('mouseenter', function(e) {
                showReactionTooltip(e, reactionData.users);
            });

            reactionEl.addEventListener('mouseleave', function() {
                hideReactionTooltip();
            });

            container.appendChild(reactionEl);
        });
    }

    // Always add "+" button to add new reactions
    const addBtn = document.createElement('div');
    addBtn.className = 'reaction-add-btn';
    addBtn.textContent = '+';
    addBtn.addEventListener('click', function(e) {
        e.stopPropagation();
        showReactionPicker(e, messageId);
    });
    addBtn.addEventListener('touchend', function(e) {
        e.preventDefault();
        e.stopPropagation();
        showReactionPicker(e, messageId);
    });
    container.appendChild(addBtn);
}

async function toggleReaction(messageId, emoji) {
    if (!currentUser) {
        console.error('No current user');
        return;
    }

    if (!messageId) {
        console.error('No message ID provided to toggleReaction');
        return;
    }

    console.log('Toggling reaction:', { messageId, emoji, userId: currentUser.id });

    try {
        const response = await api(`/api/messages/${messageId}/reactions`, {
            method: 'POST',
            body: JSON.stringify({ userId: currentUser.id, emoji })
        });

        console.log('Reaction toggle response:', response);

        // Update will come via WebSocket, but update locally for immediate feedback
        renderReactions(messageId, response.reactions);
    } catch (err) {
        console.error('Failed to toggle reaction:', err);
        showToast('Failed to add reaction');
    }
}

async function addReaction(emoji) {
    const messageId = currentReactionMessageId;
    if (!messageId) {
        console.error('No message ID set for reaction');
        return;
    }

    closeReactionPicker();
    await toggleReaction(messageId, emoji);
}

function showReactionPicker(event, messageId) {
    const picker = document.getElementById('reaction-picker');
    const backdrop = document.getElementById('reaction-picker-backdrop');
    currentReactionMessageId = messageId;

    // Clear previous emojis
    picker.innerHTML = '';

    // Available reaction emojis
    const emojis = ['👍', '👎', '😊', '🤮', '😅', '😂', '🔫', '💥', '🔥'];

    // Create emoji buttons with proper event handling
    emojis.forEach(emoji => {
        const emojiBtn = document.createElement('div');
        emojiBtn.className = 'reaction-picker-emoji';
        emojiBtn.textContent = emoji;

        // Handle both click and touch
        const handleReaction = function(e) {
            e.preventDefault();
            e.stopPropagation();
            addReaction(emoji);
        };

        emojiBtn.addEventListener('click', handleReaction);
        emojiBtn.addEventListener('touchend', handleReaction);

        picker.appendChild(emojiBtn);
    });

    // Check if mobile (screen width < 768px)
    const isMobile = window.innerWidth < 768;

    if (isMobile) {
        // On mobile, show backdrop and center the picker
        backdrop.style.display = 'block';
        backdrop.addEventListener('click', closeReactionPicker, { once: true });
        backdrop.addEventListener('touchend', closeReactionPicker, { once: true });

        picker.style.left = '50%';
        picker.style.top = '50%';
        picker.style.transform = 'translate(-50%, -50%)';
        picker.style.position = 'fixed';
    } else {
        // On desktop, position near the click
        picker.style.position = 'absolute';
        picker.style.transform = 'none';
        picker.style.left = event.pageX + 'px';
        picker.style.top = (event.pageY - 60) + 'px';

        // Close picker when clicking outside (desktop only)
        setTimeout(() => {
            document.addEventListener('click', closeReactionPicker, { once: true });
        }, 200);
    }

    picker.classList.add('show');

    event.stopPropagation();
    if (event.preventDefault) event.preventDefault();
}

function closeReactionPicker() {
    const picker = document.getElementById('reaction-picker');
    const backdrop = document.getElementById('reaction-picker-backdrop');

    picker.classList.remove('show');
    backdrop.style.display = 'none';
    currentReactionMessageId = null;
}

let reactionTooltip = null;

function showReactionTooltip(event, users) {
    hideReactionTooltip();

    reactionTooltip = document.createElement('div');
    reactionTooltip.className = 'reaction-tooltip';
    reactionTooltip.textContent = users.map(u => u.username).join(', ');

    document.body.appendChild(reactionTooltip);

    // Position tooltip
    const rect = event.target.getBoundingClientRect();
    reactionTooltip.style.left = rect.left + 'px';
    reactionTooltip.style.top = (rect.top - reactionTooltip.offsetHeight - 5) + 'px';
}

function hideReactionTooltip() {
    if (reactionTooltip) {
        reactionTooltip.remove();
        reactionTooltip = null;
    }
}

// ============ MESSAGE CONTEXT MENU ============
function showContextMenu(event, messageId, username, content) {
    const menu = document.getElementById('message-context-menu');

    // Store message data for context menu actions
    contextMenuData = { messageId, username, content };

    // Position the menu
    menu.style.display = 'block';
    menu.style.left = event.clientX + 'px';
    menu.style.top = event.clientY + 'px';

    // Close menu when clicking anywhere else
    setTimeout(() => {
        document.addEventListener('click', closeContextMenu, { once: true });
    }, 0);
}

function closeContextMenu() {
    document.getElementById('message-context-menu').style.display = 'none';
}

function contextMenuReact() {
    if (contextMenuData.messageId) {
        // Show reaction picker
        const messageEl = document.querySelector(`[data-message-id="${contextMenuData.messageId}"]`);
        if (messageEl) {
            const rect = messageEl.getBoundingClientRect();
            showReactionPicker({ pageX: rect.left + 50, pageY: rect.bottom - 30 }, contextMenuData.messageId);
        }
    }
    closeContextMenu();
}

function contextMenuReply() {
    if (contextMenuData.messageId) {
        setReplyTo(contextMenuData.messageId, contextMenuData.username, contextMenuData.content);
    }
    closeContextMenu();
}

function contextMenuCopyText() {
    if (contextMenuData.content) {
        navigator.clipboard.writeText(contextMenuData.content).then(() => {
            showToast('Text copied');
        }).catch(() => {
            // Fallback for older browsers
            const textArea = document.createElement('textarea');
            textArea.value = contextMenuData.content;
            document.body.appendChild(textArea);
            textArea.select();
            document.execCommand('copy');
            document.body.removeChild(textArea);
            showToast('Text copied');
        });
    }
    closeContextMenu();
}

function handleImageSelect(event) {
    const file = event.target.files[0];
    if (!file) return;

    // Check file type
    if (!file.type.startsWith('image/')) {
        showToast('Please select an image file');
        return;
    }

    // Check file size (20MB limit)
    if (file.size > 20 * 1024 * 1024) {
        showToast('Image too large (max 20MB)');
        return;
    }

    const reader = new FileReader();
    reader.onload = function(e) {
        selectedImageData = e.target.result;
        document.getElementById('preview-img').src = selectedImageData;
        document.getElementById('image-preview').style.display = 'block';
    };
    reader.readAsDataURL(file);
}

function cancelImage() {
    selectedImageData = null;
    document.getElementById('image-preview').style.display = 'none';
    document.getElementById('image-upload-input').value = '';
}

// ============ CHANNEL CREATION ============
function openCreateChannelModal() {
    document.getElementById('create-channel-modal').classList.add('show');
    document.getElementById('new-channel-name').value = '';
    document.getElementById('channel-is-private').checked = false;
    renderAudiencePicker('channel');
}

function closeCreateChannelModal(event) {
    if (!event || event.target.id === 'create-channel-modal') {
        document.getElementById('create-channel-modal').classList.remove('show');
    }
}

async function createChannel() {
    const name = document.getElementById('new-channel-name').value.trim();
    const isPrivate = document.getElementById('channel-is-private').checked;

    if (!name) {
        showToast('Please enter a channel name');
        return;
    }

    try {
        await api('/api/channels', {
            method: 'POST',
            body: JSON.stringify({ name, isPrivate, audience: readAudience('channel') })
        });

        showToast('Channel created!');
        closeCreateChannelModal();
        await loadChannels();
    } catch (err) {
        showTerminalAlert('ERROR: ' + err.message);
    }
}

// ============ DM CREATION ============
let dmSearchTimeout = null;

function openNewDMModal() {
    document.getElementById('new-dm-modal').classList.add('show');
    document.getElementById('dm-user-search').value = '';
    document.getElementById('user-search-results').style.display = 'none';
    document.getElementById('user-search-results').innerHTML = '';
}

function closeNewDMModal(event) {
    if (!event || event.target.id === 'new-dm-modal') {
        document.getElementById('new-dm-modal').classList.remove('show');
    }
}

async function searchUsers() {
    const query = document.getElementById('dm-user-search').value.trim();

    if (query.length < 2) {
        document.getElementById('user-search-results').style.display = 'none';
        return;
    }

    // Debounce search
    if (dmSearchTimeout) clearTimeout(dmSearchTimeout);

    dmSearchTimeout = setTimeout(async () => {
        try {
            const users = await api(`/api/users/search?q=${encodeURIComponent(query)}`);
            const resultsDiv = document.getElementById('user-search-results');

            if (users.length === 0) {
                resultsDiv.innerHTML = '<div style="padding: 10px; color: #888;">No users found</div>';
            } else {
                resultsDiv.innerHTML = users.map(user => `
                    <div onclick="createDM(${Number(user.id)}, '${escapeHtml(user.username)}')" style="padding: 8px 10px; cursor: pointer; border-bottom: 1px solid #004d15;" onmouseover="this.style.background='rgba(0, 255, 65, 0.05)'" onmouseout="this.style.background='transparent'">
                        <div style="font-weight: bold; color: #00ff41;">${escapeHtml(user.username)}</div>
                        <div style="font-size: 9px; color: #888;">${escapeHtml([user.rank_abbrev, user.branch_label].filter(Boolean).join(' · ') || '--')}</div>
                    </div>
                `).join('');
            }

            resultsDiv.style.display = 'block';
        } catch (err) {
            console.error('Search error:', err);
        }
    }, 300);
}

async function createDM(targetUserId, targetUsername) {
    try {
        const dm = await api('/api/dms/create', {
            method: 'POST',
            body: JSON.stringify({ targetUserId })
        });

        closeNewDMModal();
        await loadChannels();

        // Switch to the new DM
        const displayName = dm.name.replace('DM_', '');
        await switchChannel(dm.id, displayName, true);

        showToast(`DM with ${targetUsername} ready`);
    } catch (err) {
        showToast('Error creating DM');
    }
}

// ============ SERVICE PROFILE (from VA) ============

const COMPONENT_LABELS = { active: 'Active', reserve: 'Reserve', guard: 'National Guard' };
const ERA_LABELS = { wwii: 'WWII', korea: 'Korea', vietnam: 'Vietnam', gulf_war: 'Gulf War', post_911: 'Post-9/11', peacetime: 'Peacetime' };
const RANK_GROUP_LABELS = { officer: 'Officer', warrant: 'Warrant Officer', nco: 'NCO / Petty Officer', junior_enlisted: 'Junior Enlisted' };
const DISCHARGE_LABELS = {
    honorable: 'Honorable', general: 'General (Under Honorable Conditions)', other_than_honorable: 'Other Than Honorable',
    bad_conduct: 'Bad Conduct', dishonorable: 'Dishonorable', honorable_for_va_purposes: 'Honorable for VA purposes',
    dishonorable_for_va_purposes: 'Dishonorable for VA purposes', uncharacterized: 'Uncharacterized',
    unknown: 'Unknown', still_serving: 'Still serving',
};

function serviceYears(p) {
    if (!p?.service_start) return '--';
    const start = p.service_start.slice(0, 4);
    const end = p.currently_serving || !p.service_end ? 'PRESENT' : p.service_end.slice(0, 4);
    return `${start}–${end}`;
}

function yesNo(v) { return v ? 'YES' : 'NO'; }

function renderProfile(member, { isSelf }) {
    const p = member.profile || {};
    document.getElementById('profile-username').textContent = member.username;

    const deployments = (p.deployments || []).map(d =>
        `${d.country || d.location}${d.start ? ` (${d.start.slice(0, 4)})` : ''}`).join(', ') || 'NONE ON RECORD';

    const rows = [
        ['RANK', p.rank_title ? `${p.rank_abbrev} · ${p.rank_title} (${p.pay_grade})` : '--'],
        ['RANK_GROUP', RANK_GROUP_LABELS[p.rank_group] || '--'],
        ['BRANCH', (p.branches || []).length > 1
            ? p.branches.map(b => b.replace('_', ' ')).join(', ').toUpperCase()
            : (p.branch_label || '--').toUpperCase()],
        ['COMPONENT', (p.components || []).map(c => COMPONENT_LABELS[c] || c).join(', ') || '--'],
        ['SERVICE_YEARS', serviceYears(p)],
        ['STATUS', p.currently_serving ? 'CURRENTLY SERVING' : (p.retired ? 'RETIRED' : 'SEPARATED')],
        ['ERA', (p.eras || []).map(e => ERA_LABELS[e] || e).join(', ') || '--'],
        ['COMBAT_VETERAN', yesNo(p.combat)],
        ['DEPLOYMENTS', deployments],
    ];
    if (isSelf) {
        rows.push(['CHARACTER_OF_SERVICE', `${DISCHARGE_LABELS[p.discharge_category] || '--'} 🔒`]);
    }
    rows.push(['MEMBER_SINCE', member.join_date || '--']);

    document.getElementById('profile-info').innerHTML = rows.map(([label, value]) => `
        <div class="profile-row">
            <span class="stat-label">${label}:</span>
            <span class="stat-value">${escapeHtml(value)}</span>
        </div>`).join('');

    const verified = p.verified_at ? new Date(p.verified_at).toISOString().slice(0, 10) : '--';
    const source = p.source === 'mock' ? ' (MOCK VA DATA)' : '';
    document.getElementById('profile-verification').innerHTML =
        `VERIFICATION: VA.GOV SERVICE RECORD${source}<br/>VERIFIED_ON: ${escapeHtml(verified)}` +
        (isSelf ? '<br/>🔒 = VISIBLE ONLY TO YOU. USED FOR CHANNEL ACCESS, NEVER SHOWN TO OTHERS.' : '');

    document.getElementById('referral-section').classList.toggle('hidden', !isSelf);
    document.getElementById('profile-reverify').classList.toggle('hidden', !isSelf);
    document.getElementById('profile-account').classList.toggle('hidden', !isSelf);
}

async function loadUserProfile() {
    if (!currentUser) return;
    currentUser = await api('/api/me');
    renderProfile(currentUser, { isSelf: true });
    await loadReferralData();
}

async function showMemberProfile(memberId) {
    try {
        if (memberId === currentUser?.id) {
            renderProfile(currentUser, { isSelf: true });
        } else {
            renderProfile(await api(`/api/members/${memberId}`), { isSelf: false });
        }
        document.getElementById('profile-popup').classList.add('show');
    } catch (err) {
        showToast('Could not load profile');
    }
}

// ============ AUDIENCE PICKER (who can see a channel or net) ============

const AUDIENCE_BRANCHES = [
    ['army', 'Army'], ['navy', 'Navy'], ['air_force', 'Air Force'], ['marine_corps', 'Marine Corps'],
    ['coast_guard', 'Coast Guard'], ['space_force', 'Space Force'],
];

function renderAudiencePicker(prefix) {
    const el = document.getElementById(`${prefix}-audience`);
    if (!el) return;
    const p = currentUser?.profile || {};
    const myBranches = p.branches || [];
    const option = (value, label, allowed) => `<option value="${value}" ${allowed ? '' : 'disabled'}>${label}${allowed ? '' : ' (not you)'}</option>`;
    el.innerHTML = `
        <div class="form-group">
            <label class="form-label">WHO_CAN_JOIN:</label>
            <select class="form-input" id="${prefix}-aud-rank">
                <option value="">All ranks</option>
                ${option('officer,warrant', 'Officers + warrant officers', ['officer', 'warrant'].includes(p.rank_group))}
                ${option('officer', 'Commissioned officers only', p.rank_group === 'officer')}
                ${option('nco', 'NCOs / petty officers', p.rank_group === 'nco')}
                ${option('nco,junior_enlisted', 'All enlisted', ['nco', 'junior_enlisted'].includes(p.rank_group))}
            </select>
        </div>
        <div class="form-group">
            <select class="form-input" id="${prefix}-aud-branch">
                <option value="">All branches</option>
                ${AUDIENCE_BRANCHES.map(([v, l]) => option(v, `${l} only`, myBranches.includes(v))).join('')}
            </select>
        </div>
        <div class="form-group">
            <select class="form-input" id="${prefix}-aud-component">
                <option value="">Active, Guard and Reserve</option>
                ${option('active', 'Active component only', (p.components || []).includes('active'))}
                ${option('reserve,guard', 'Guard and Reserve only', (p.components || []).some(c => c === 'reserve' || c === 'guard'))}
            </select>
        </div>
        <div class="audience-flags">
            <label><input type="checkbox" id="${prefix}-aud-combat" ${p.combat ? '' : 'disabled'} /> Combat veterans</label>
            <label><input type="checkbox" id="${prefix}-aud-retired" ${p.retired ? '' : 'disabled'} /> Retirees</label>
            <label><input type="checkbox" id="${prefix}-aud-honorable" ${p.honorable ? '' : 'disabled'} /> Honorable discharge</label>
        </div>
        <div style="font-size: 9px; color: #666; margin-top: 6px;">You can only open rooms to groups you belong to.</div>
    `;
}

function readAudience(prefix) {
    const val = (id) => document.getElementById(`${prefix}-aud-${id}`)?.value || '';
    const checked = (id) => !!document.getElementById(`${prefix}-aud-${id}`)?.checked;
    const audience = {};
    if (val('rank')) audience.rank_groups = val('rank').split(',');
    if (val('branch')) audience.branches = [val('branch')];
    if (val('component')) audience.components = val('component').split(',');
    if (checked('combat')) audience.combat = true;
    if (checked('retired')) audience.retired = true;
    if (checked('honorable')) audience.honorable = true;
    return Object.keys(audience).length ? audience : null;
}

// ============ REFERRAL SYSTEM ============

let currentInviteCode = null;

// Toast notification helper
function showToast(message) {
    const existing = document.querySelector('.toast');
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    document.body.appendChild(toast);

    setTimeout(() => toast.remove(), 3000);
}

// Terminal-style modals
let terminalModalResolve = null;

function showTerminalAlert(message) {
    const modal = document.getElementById('terminal-modal');
    const messageDiv = document.getElementById('terminal-modal-message');
    const buttonsDiv = document.getElementById('terminal-modal-buttons');

    messageDiv.textContent = message;
    buttonsDiv.innerHTML = '<button onclick="closeTerminalModal()" style="padding: 8px 20px; background: rgba(0, 255, 65, 0.1); border: 1px solid #00ff41; color: #00ff41; cursor: pointer; font-family: \'JetBrains Mono\', monospace; font-size: 11px;">OK</button>';
    modal.style.display = 'flex';
}

function showTerminalConfirm(message) {
    return new Promise((resolve) => {
        const modal = document.getElementById('terminal-modal');
        const messageDiv = document.getElementById('terminal-modal-message');
        const buttonsDiv = document.getElementById('terminal-modal-buttons');

        terminalModalResolve = resolve;

        messageDiv.textContent = message;
        buttonsDiv.innerHTML = `
            <button onclick="closeTerminalModal(false)" style="padding: 8px 20px; background: rgba(255, 0, 0, 0.1); border: 1px solid #ff0000; color: #ff0000; cursor: pointer; font-family: 'JetBrains Mono', monospace; font-size: 11px;">CANCEL</button>
            <button onclick="closeTerminalModal(true)" style="padding: 8px 20px; background: rgba(0, 255, 65, 0.1); border: 1px solid #00ff41; color: #00ff41; cursor: pointer; font-family: 'JetBrains Mono', monospace; font-size: 11px;">CONFIRM</button>
        `;
        modal.style.display = 'flex';
    });
}

function closeTerminalModal(result) {
    const modal = document.getElementById('terminal-modal');
    modal.style.display = 'none';

    if (terminalModalResolve) {
        terminalModalResolve(result === true);
        terminalModalResolve = null;
    }
}

// Load referral data for current user
async function loadReferralData() {
    if (!currentUser) return;

    try {
        // Get invite stats
        const inviteData = await api(`/api/invites/${currentUser.id}`);
        document.getElementById('invites-remaining').textContent = inviteData.weeklyInvitesRemaining;
        document.getElementById('total-referrals').textContent = inviteData.totalReferrals;

        // Check if user was referred by someone
        const referrerData = await api(`/api/users/${currentUser.id}/referrer`);
        if (referrerData.referrer) {
            document.getElementById('referred-by-section').classList.remove('hidden');
            document.getElementById('referred-by-name').textContent = referrerData.referrer.username;
        }

        // Load list of people this user has referred
        const referralsData = await api(`/api/users/${currentUser.id}/referrals`);
        if (referralsData.count > 0) {
            document.getElementById('referrals-list').classList.remove('hidden');
            const container = document.getElementById('referrals-container');
            container.innerHTML = referralsData.referrals.map(r =>
                `<div class="referral-badge">${r.username}</div>`
            ).join('');
        }

        // Show most recent unused invite if exists
        const unusedInvite = inviteData.invites.find(i => !i.used_by);
        if (unusedInvite) {
            currentInviteCode = unusedInvite.code;
            document.getElementById('current-invite-code').textContent = unusedInvite.code;
            document.getElementById('invite-code-display').classList.remove('hidden');
        }
    } catch (err) {
        console.error('Error loading referral data:', err);
    }
}

// Generate a new invite code
async function generateInvite() {
    if (!currentUser) return;

    try {
        const result = await api('/api/invites', {
            method: 'POST',
            body: JSON.stringify({ userId: currentUser.id })
        });

        if (result.error) {
            showToast(result.error);
            return;
        }

        currentInviteCode = result.invite.code;
        document.getElementById('current-invite-code').textContent = result.invite.code;
        document.getElementById('invite-code-display').classList.remove('hidden');
        document.getElementById('invites-remaining').textContent = result.remaining;

        showToast('INVITE_CODE_GENERATED!');
    } catch (err) {
        showToast('ERROR_GENERATING_INVITE');
    }
}

// Copy invite code to clipboard
async function copyInviteCode() {
    if (!currentInviteCode) return;

    try {
        await navigator.clipboard.writeText(currentInviteCode);
        showToast('CODE_COPIED: ' + currentInviteCode);
    } catch (err) {
        // Fallback for older browsers
        const textArea = document.createElement('textarea');
        textArea.value = currentInviteCode;
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand('copy');
        document.body.removeChild(textArea);
        showToast('CODE_COPIED: ' + currentInviteCode);
    }
}

// Share invite via native share or copy link
async function shareInvite() {
    if (!currentInviteCode) return;

    const shareText = `Join The O Club - verified veterans only. Use my invite code: ${currentInviteCode}`;
    const shareUrl = window.location.origin + '?invite=' + currentInviteCode;

    if (navigator.share) {
        try {
            await navigator.share({
                title: 'The O Club invite',
                text: shareText,
                url: shareUrl
            });
            showToast('INVITE_SHARED!');
        } catch (err) {
            if (err.name !== 'AbortError') {
                copyInviteCode();
            }
        }
    } else {
        // Fallback: copy to clipboard
        try {
            await navigator.clipboard.writeText(shareText + '\n' + shareUrl);
            showToast('INVITE_LINK_COPIED!');
        } catch (err) {
            copyInviteCode();
        }
    }
}

// Check for invite code in URL on page load
function checkInviteCode() {
    const urlParams = new URLSearchParams(window.location.search);
    const inviteCode = urlParams.get('invite');
    if (inviteCode) {
        // Store for use during signup
        sessionStorage.setItem('pendingInviteCode', inviteCode);
        showToast('INVITE_CODE_DETECTED: ' + inviteCode);
    }
}

// Call on page load
document.addEventListener('DOMContentLoaded', checkInviteCode);

// ============ NETS (AUDIO ROOMS) SYSTEM ============

let currentNetId = null;
let currentNetData = null;
let netRefreshInterval = null;
let netChatRefreshInterval = null;

// WebSocket for real-time updates
let ws = null;
let wsReconnectAttempts = 0;
const WS_MAX_RECONNECT_ATTEMPTS = 5;

// Voice state
let voiceEnabled = false;

// Check if voice (Cloudflare Calls) is configured on server
async function checkVoiceEnabled() {
    voiceEnabled = await checkVoiceConfig();
    console.log('Voice enabled:', voiceEnabled);
}

// Initialize voice check on page load
document.addEventListener('DOMContentLoaded', checkVoiceEnabled);

// ============ WEBSOCKET REAL-TIME UPDATES ============

function connectWebSocket() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;

    console.log('Connecting to WebSocket:', wsUrl);
    ws = new WebSocket(wsUrl);

    ws.onopen = async () => {
        console.log('✓ WebSocket connected');
        wsReconnectAttempts = 0;
        ws.send(JSON.stringify({ type: 'auth', token: await authToken() }));

        // If we're in a net, subscribe to updates
        if (currentNetId) {
            ws.send(JSON.stringify({ type: 'subscribe', netId: currentNetId }));
        }
    };

    ws.onmessage = (event) => {
        try {
            const message = JSON.parse(event.data);
            handleWebSocketMessage(message);
        } catch (err) {
            console.error('Error parsing WebSocket message:', err);
        }
    };

    ws.onerror = (error) => {
        console.error('WebSocket error:', error);
    };

    ws.onclose = () => {
        console.log('WebSocket disconnected');
        ws = null;

        // Attempt to reconnect if we haven't exceeded max attempts
        if (wsReconnectAttempts < WS_MAX_RECONNECT_ATTEMPTS) {
            wsReconnectAttempts++;
            const delay = Math.min(1000 * Math.pow(2, wsReconnectAttempts), 30000);
            console.log(`Reconnecting WebSocket in ${delay}ms (attempt ${wsReconnectAttempts}/${WS_MAX_RECONNECT_ATTEMPTS})`);
            setTimeout(connectWebSocket, delay);
        }
    };
}

function handleWebSocketMessage(message) {
    const { event, data, netId } = message;

    console.log('WebSocket event:', event, data);

    // Handle global events (not specific to a net)
    switch (event) {
        case 'net:created':
            // New net was created - refresh the net lists
            loadNets();
            loadNetsInOverview();
            return;

        case 'net:ended':
            // A net ended - refresh the net lists
            loadNets();
            loadNetsInOverview();
            // If we're in the net that ended, close it
            if (currentNetId && String(data.netId) === String(currentNetId)) {
                closeNetRoom();
                showToast('NET_ENDED by host');
            }
            return;

        case 'channel:created':
            // New channel created - refresh channel list
            loadChannels();
            return;

        case 'dm:created':
            // New DM created - refresh channel list
            loadChannels();
            return;

        case 'channel:message':
            // New message in a channel - only append if we're viewing that channel
            if (currentChannelId && String(data.channelId) === String(currentChannelId)) {
                const chatMessages = document.getElementById('chat-messages');
                appendMessage(data.message, chatMessages);
                chatMessages.scrollTop = chatMessages.scrollHeight;
            }
            return;

        case 'message:reactions':
            // Reaction update for a message
            if (currentChannelId && String(data.channelId) === String(currentChannelId)) {
                renderReactions(data.messageId, data.reactions);
            }
            return;
    }

    // Only process net-specific messages for the current net
    if (netId && String(netId) !== String(currentNetId)) {
        return;
    }

    switch (event) {
        case 'net:message':
            // New chat message received
            appendNetMessage(data);
            break;

        case 'net:participant:join':
            playJoinSound();
            loadNetRoom();
            break;

        case 'net:participant:leave':
            playLeaveSound();
            loadNetRoom();
            break;

        case 'net:participant:role':
            // If this user was promoted/demoted, handle voice change
            if (data.userId === currentUser?.id) {
                const isSpeaker = ['host', 'co-host', 'speaker'].includes(data.role);
                if (isSpeaker) {
                    onPromotedToSpeaker(currentNetId, currentUser);
                } else {
                    onDemotedToListener();
                }
            }
            loadNetRoom();
            break;

        case 'net:participant:mute':
        case 'net:request:new':
        case 'net:request:denied':
            loadNetRoom();
            break;

        case 'voice:track:new':
            // New speaker track — pull it
            if (data.username !== currentUser?.username) {
                onNewSpeaker(currentNetId, currentUser?.id, data);
            }
            break;

        case 'voice:track:removed':
            // Speaker left or was demoted
            onSpeakerLeft(data.username);
            break;

        default:
            console.log('Unhandled WebSocket event:', event);
    }
}

function appendNetMessage(message) {
    const chatContainer = document.getElementById('net-chat-messages');
    if (!chatContainer) return;

    const shouldScroll = chatContainer.scrollTop + chatContainer.clientHeight >= chatContainer.scrollHeight - 50;

    const time = new Date(message.timestamp);
    const timeStr = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;

    const messageDiv = document.createElement('div');
    messageDiv.className = 'message';
    messageDiv.style.marginBottom = '8px';
    messageDiv.innerHTML = `
        <span style="color: #ffaa00;">${message.username}</span>
        <span style="color: #666; font-size: 9px;">[${timeStr}]</span>
        <div>${escapeHtml(message.content)}</div>
    `;

    chatContainer.appendChild(messageDiv);

    if (shouldScroll) {
        chatContainer.scrollTop = chatContainer.scrollHeight;
    }
}

// Connect WebSocket on page load
// Connected from routeAfterLogin() once the member is verified.

// ============ VOICE (Cloudflare Calls) ============

// Speaking state tracking for UI indicators
const speakingUsers = new Set();

/**
 * Handle speaking state changes from the voice module.
 * Updates speaker cards with speaking glow indicator.
 */
function handleSpeakingChange(username, isSpeaking) {
    if (isSpeaking) {
        speakingUsers.add(username);
    } else {
        speakingUsers.delete(username);
    }

    // Update speaker cards UI
    document.querySelectorAll('.speaker-card').forEach(card => {
        const nameEl = card.querySelector('.speaker-name');
        if (nameEl?.textContent === username) {
            card.classList.toggle('speaking', isSpeaking);
        }
    });

    // Update mini player speakers
    document.querySelectorAll('.mini-speaker').forEach(el => {
        if (el.dataset.username === username) {
            el.classList.toggle('speaking', isSpeaking);
        }
    });
}

/**
 * Connect to voice room for a net.
 */
async function connectToVoiceRoom(netId, role) {
    if (!voiceEnabled) {
        // Re-check — initial async check may not have completed yet
        voiceEnabled = await checkVoiceConfig();
    }
    if (!voiceEnabled) {
        console.log('Voice not available');
        return false;
    }

    try {
        const success = await joinVoiceRoom(
            netId,
            currentUser,
            role,
            handleSpeakingChange
        );

        if (success) {
            showToast('AUDIO_CONNECTED');
        }
        return success;
    } catch (err) {
        console.error('Voice connection error:', err);
        showToast('Audio connection failed');
        return false;
    }
}

/**
 * Disconnect from voice room.
 */
async function disconnectVoiceRoom() {
    await leaveVoiceRoom();
    speakingUsers.clear();
}

// Load all live nets
async function loadNets() {
    try {
        const nets = await api('/api/nets?status=live');
        const container = document.getElementById('nets-container');

        if (nets.length === 0) {
            container.innerHTML = `
                <div style="text-align: center; color: #666; padding: 30px;">
                    <div style="font-size: 24px; margin-bottom: 10px;">📻</div>
                    <div>No live nets right now</div>
                    <div style="font-size: 10px; margin-top: 5px;">Be the first to start one!</div>
                </div>
            `;
            return;
        }

        container.innerHTML = nets.map(net => `
            <div class="net-item" onclick="joinNet(${Number(net.id)})">
                <span class="net-item-live">●</span>
                <div class="net-item-info">
                    <div class="net-item-name">${escapeHtml(net.name)}</div>
                    <div class="net-item-host">Host: ${escapeHtml(net.host_username)}</div>
                    ${net.audience ? `<div class="audience-tag">🔒 ${escapeHtml(net.audience_label)}</div>` : ''}
                </div>
                <div class="net-item-stats">
                    <div class="net-item-count">${net.participant_count}</div>
                    <div>listening</div>
                    <div style="margin-top: 5px;">${net.speaker_count} speakers</div>
                </div>
            </div>
        `).join('');
    } catch (err) {
        console.error('Error loading nets:', err);
    }
}

// Also update the overview stages section to show nets
async function loadNetsInOverview() {
    try {
        const nets = await api('/api/nets?status=live');
        const stagesContainer = document.querySelector('.live-stages');

        if (!stagesContainer) return;

        // Clear and rebuild (avoid innerHTML += which destroys event handlers)
        stagesContainer.innerHTML = '';

        const header = document.createElement('div');
        header.style.cssText = 'font-weight: bold; margin-bottom: 15px; color: #00ff41;';
        header.textContent = 'LIVE_NETS';
        stagesContainer.appendChild(header);

        if (nets.length === 0) {
            const emptyMsg = document.createElement('div');
            emptyMsg.style.cssText = 'text-align: center; color: #666; padding: 20px;';
            emptyMsg.innerHTML = '<div>No live nets</div>';
            stagesContainer.appendChild(emptyMsg);
        } else {
            nets.slice(0, 4).forEach(net => {
                const stageItem = document.createElement('div');
                stageItem.className = 'stage-item';
                stageItem.style.cursor = 'pointer';
                stageItem.onclick = () => joinNet(net.id);
                stageItem.innerHTML = `
                    <span class="live-indicator">●</span>
                    <span>${escapeHtml(net.name)}${net.audience ? ' 🔒' : ''}</span>
                    <span class="stage-listeners">${Number(net.participant_count)}</span>
                `;
                stagesContainer.appendChild(stageItem);
            });
        }

        // Add button as DOM element to preserve event handlers
        const buttonContainer = document.createElement('div');
        buttonContainer.style.marginTop = '15px';
        const startButton = document.createElement('button');
        startButton.className = 'btn-primary';
        startButton.style.cssText = 'font-size: 10px; padding: 8px;';
        startButton.textContent = '+ START_NET';
        startButton.onclick = showCreateNetModal;
        buttonContainer.appendChild(startButton);
        stagesContainer.appendChild(buttonContainer);
    } catch (err) {
        console.error('Error loading nets in overview:', err);
    }
}

// Show create net modal
function showCreateNetModal() {
    document.getElementById('create-net-modal').classList.add('show');
    renderAudiencePicker('net');
    document.getElementById('new-net-name').focus();
}

// Close create net modal
function closeCreateNetModal(event) {
    if (!event || event.target.id === 'create-net-modal') {
        document.getElementById('create-net-modal').classList.remove('show');
        document.getElementById('new-net-name').value = '';
        document.getElementById('new-net-description').value = '';
    }
}

// Create a new net
async function createNet() {
    if (!currentUser) return;

    const name = document.getElementById('new-net-name').value.trim().toUpperCase().replace(/\s+/g, '_');
    const description = document.getElementById('new-net-description').value.trim();

    if (!name) {
        showToast('Please enter a net name');
        return;
    }

    try {
        const net = await api('/api/nets', {
            method: 'POST',
            body: JSON.stringify({ name, description, audience: readAudience('net') })
        });

        closeCreateNetModal();
        showToast('NET_CREATED! You are now LIVE');
        await joinNet(net.id);
        await loadNets();
        await loadNetsInOverview();
    } catch (err) {
        showTerminalAlert('ERROR: ' + err.message);
    }
}

// Join a net
async function joinNet(netId) {
    if (!currentUser) return;

    try {
        await api(`/api/nets/${netId}/join`, {
            method: 'POST',
            body: JSON.stringify({ userId: currentUser.id })
        });

        currentNetId = netId;
        await loadNetRoom();
        document.getElementById('net-popup').classList.add('show');

        // Subscribe to WebSocket updates for this net
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'subscribe', netId: currentNetId }));
            console.log('Subscribed to WebSocket updates for net', currentNetId);
        }

        // Connect to Cloudflare voice room
        const myParticipant = (await api(`/api/nets/${netId}`)).participants?.find(p => p.user_id === currentUser.id);
        const myRole = myParticipant?.role || 'listener';
        await connectToVoiceRoom(netId, myRole);

        // Keep chat polling as fallback (reduced frequency since WebSocket handles it)
        netChatRefreshInterval = setInterval(loadNetChat, 30000);
        // Keep room state polling as fallback in case WebSocket drops
        netRefreshInterval = setInterval(loadNetRoom, 10000);

    } catch (err) {
        showToast(err.status === 403 ? err.message : 'Error joining net');
    }
}

// Track previous role for token refresh
let previousNetRole = null;

// Load net room data
async function loadNetRoom() {
    if (!currentNetId) return;

    try {
        const net = await api(`/api/nets/${currentNetId}`);
        currentNetData = net;

        // Update header
        document.getElementById('net-room-name').textContent = net.name;
        document.getElementById('net-room-host').textContent = `Hosted by: ${net.host_username}`;

        // Get current user's role
        const myParticipant = net.participants.find(p => p.user_id === currentUser.id);
        const myRole = myParticipant?.role || 'listener';
        const isHost = myRole === 'host' || myRole === 'co-host';

        // Check if role upgraded to speaker - voice module handles promotion via WebSocket
        previousNetRole = myRole;

        // Render speakers (Clubhouse-style: prominent cards with speaking glow)
        const speakers = net.participants.filter(p => ['host', 'co-host', 'speaker'].includes(p.role));
        const speakersGrid = document.getElementById('speakers-grid');
        speakersGrid.innerHTML = speakers.map(speaker => {
            const isSpeakingNow = speakingUsers.has(speaker.username);
            return `
            <div class="speaker-card ${speaker.role}${isSpeakingNow ? ' speaking' : ''}${speaker.is_muted ? ' muted' : ''}">
                <div class="speaker-avatar-ring${isSpeakingNow ? ' active' : ''}">
                    <div class="speaker-avatar">${speaker.username.charAt(0)}</div>
                </div>
                ${speaker.is_muted ? '<span class="speaker-muted-badge">MIC OFF</span>' : ''}
                <div class="speaker-name">${speaker.username}</div>
                <div class="speaker-role">${speaker.role.toUpperCase()}</div>
                ${isHost && speaker.role === 'speaker' ? `
                    <button class="request-btn deny" style="margin-top: 5px;" onclick="demoteSpeaker(${speaker.user_id})">DEMOTE</button>
                ` : ''}
            </div>
        `}).join('');

        // Render listeners (Clubhouse-style: smaller avatars in a row)
        const listeners = net.participants.filter(p => p.role === 'listener');
        document.getElementById('listeners-count').textContent = `LISTENERS: ${listeners.length}`;
        document.getElementById('listeners-list').innerHTML = listeners.map(listener => `
            <div class="listener-avatar" title="${listener.username}">
                <div class="listener-avatar-circle">${listener.username.charAt(0)}</div>
                <div class="listener-name">${listener.username}</div>
            </div>
        `).join('');

        // Render speak requests (for hosts only)
        const requestsPanel = document.getElementById('requests-panel');
        if (isHost && net.pendingRequests?.length > 0) {
            requestsPanel.classList.remove('hidden');
            document.getElementById('requests-list').innerHTML = net.pendingRequests.map(req => `
                <div class="request-item">
                    <span>${req.username} wants to speak</span>
                    <div class="request-actions">
                        <button class="request-btn approve" onclick="approveSpeaker(${req.id}, ${req.user_id})">APPROVE</button>
                        <button class="request-btn deny" onclick="denySpeaker(${req.id})">DENY</button>
                    </div>
                </div>
            `).join('');
        } else {
            requestsPanel.classList.add('hidden');
        }

        // Render controls based on role
        renderNetControls(myRole, myParticipant?.is_muted);

        // Also update mini player if it's visible
        if (document.getElementById('net-mini-player').classList.contains('show')) {
            updateMiniPlayer();
        }

    } catch (err) {
        console.error('Error loading net room:', err);
    }
}

// Render net controls based on user role
function renderNetControls(role, isMuted) {
    const controls = document.getElementById('net-controls');
    let html = '';

    if (role === 'host' || role === 'co-host') {
        html += `
            <button class="net-control-btn ${isMuted ? 'unmute' : 'mute'}" onclick="toggleMute()">
                ${isMuted ? '🎤 UNMUTE' : '🔇 MUTE'}
            </button>
            <button class="net-control-btn danger" onclick="endNet()">END_NET</button>
        `;
    } else if (role === 'speaker') {
        html += `
            <button class="net-control-btn ${isMuted ? 'unmute' : 'mute'}" onclick="toggleMute()">
                ${isMuted ? '🎤 UNMUTE' : '🔇 MUTE'}
            </button>
        `;
    } else {
        html += `
            <button class="net-control-btn request" onclick="requestToSpeak()">✋ REQUEST_TO_SPEAK</button>
        `;
    }

    html += `<button class="net-control-btn" onclick="leaveNet()">LEAVE_NET</button>`;
    controls.innerHTML = html;
}

// Load net chat messages
async function loadNetChat() {
    if (!currentNetId) return;

    try {
        const messages = await api(`/api/nets/${currentNetId}/messages`);
        const chatContainer = document.getElementById('net-chat-messages');
        const shouldScroll = chatContainer.scrollTop + chatContainer.clientHeight >= chatContainer.scrollHeight - 50;

        chatContainer.innerHTML = messages.map(msg => {
            const time = new Date(msg.timestamp);
            const timeStr = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
            return `
                <div class="message" style="margin-bottom: 8px;">
                    <span style="color: #ffaa00;">${msg.username}</span>
                    <span style="color: #666; font-size: 9px;">[${timeStr}]</span>
                    <div>${escapeHtml(msg.content)}</div>
                </div>
            `;
        }).join('');

        if (shouldScroll) {
            chatContainer.scrollTop = chatContainer.scrollHeight;
        }
    } catch (err) {
        console.error('Error loading net chat:', err);
    }
}

// Send net chat message
async function sendNetMessage() {
    if (!currentNetId || !currentUser) return;

    const input = document.getElementById('net-chat-input');
    const content = input.value.trim();
    if (!content) return;

    try {
        await api(`/api/nets/${currentNetId}/messages`, {
            method: 'POST',
            body: JSON.stringify({ userId: currentUser.id, content })
        });
        input.value = '';
        await loadNetChat();
    } catch (err) {
        showToast('Error sending message');
    }
}

// Toggle mute (for speakers)
async function toggleMute() {
    if (!currentNetId || !currentUser) return;

    try {
        const result = await api(`/api/nets/${currentNetId}/toggle-mute`, {
            method: 'POST',
            body: JSON.stringify({ userId: currentUser.id })
        });

        console.log('Mute toggle result:', result.is_muted);

        // Toggle actual microphone via voice module
        toggleMuteState();

        await loadNetRoom();
    } catch (err) {
        console.error('Error toggling mute:', err);
        showToast('Error toggling mute');
    }
}

// Request to speak
async function requestToSpeak() {
    if (!currentNetId || !currentUser) return;

    try {
        const result = await api(`/api/nets/${currentNetId}/request-speak`, {
            method: 'POST',
            body: JSON.stringify({ userId: currentUser.id })
        });
        showToast(result.message || 'Request sent to host');
    } catch (err) {
        showToast('Error requesting to speak');
    }
}

// Approve speaker (host only)
async function approveSpeaker(requestId, targetUserId) {
    if (!currentNetId || !currentUser) return;

    try {
        const result = await api(`/api/nets/${currentNetId}/approve-speaker`, {
            method: 'POST',
            body: JSON.stringify({ userId: currentUser.id, targetUserId, requestId })
        });

        if (result.error) {
            showToast(result.error);
        } else {
            showToast('Speaker approved');
            await loadNetRoom();
        }
    } catch (err) {
        showToast('Error approving speaker');
    }
}

// Deny speaker (host only)
async function denySpeaker(requestId) {
    if (!currentNetId || !currentUser) return;

    try {
        await api(`/api/nets/${currentNetId}/deny-speaker`, {
            method: 'POST',
            body: JSON.stringify({ userId: currentUser.id, requestId })
        });
        showToast('Request denied');
        await loadNetRoom();
    } catch (err) {
        showToast('Error denying speaker');
    }
}

// Demote speaker back to listener (host only)
async function demoteSpeaker(targetUserId) {
    if (!currentNetId || !currentUser) return;

    try {
        await api(`/api/nets/${currentNetId}/demote-speaker`, {
            method: 'POST',
            body: JSON.stringify({ targetUserId })
        });
        showToast('Speaker demoted to listener');
        await loadNetRoom();
    } catch (err) {
        showToast('Error demoting speaker');
    }
}

// Leave net
async function leaveNet() {
    if (!currentNetId || !currentUser) return;

    try {
        await api(`/api/nets/${currentNetId}/leave`, {
            method: 'POST',
            body: JSON.stringify({ userId: currentUser.id })
        });
        closeNetRoom();
        showToast('Left the net');
        await loadNets();
        await loadNetsInOverview();
    } catch (err) {
        showToast('Error leaving net');
    }
}

// End net (host only)
async function endNet() {
    if (!currentNetId || !currentUser) return;

    const confirmed = await showTerminalConfirm('Are you sure you want to end this net? All participants will be disconnected.');
    if (!confirmed) return;

    try {
        await api(`/api/nets/${currentNetId}/end`, {
            method: 'POST',
            body: JSON.stringify({ userId: currentUser.id })
        });
        closeNetRoom();
        showToast('Net ended');
        await loadNets();
        await loadNetsInOverview();
    } catch (err) {
        showToast('Error ending net');
    }
}

// Close net room popup
function closeNetRoom() {
    document.getElementById('net-popup').classList.remove('show');
    document.getElementById('net-mini-player').classList.remove('show');

    // Unsubscribe from WebSocket updates
    if (ws && ws.readyState === WebSocket.OPEN && currentNetId) {
        ws.send(JSON.stringify({ type: 'unsubscribe' }));
        console.log('Unsubscribed from WebSocket updates');
    }

    currentNetId = null;
    currentNetData = null;
    previousNetRole = null;

    // Disconnect from voice room
    disconnectVoiceRoom();

    // Clear intervals
    if (netRefreshInterval) {
        clearInterval(netRefreshInterval);
        netRefreshInterval = null;
    }
    if (netChatRefreshInterval) {
        clearInterval(netChatRefreshInterval);
        netChatRefreshInterval = null;
    }
}

// Minimize net to mini player
function minimizeNet() {
    if (!currentNetData) return;

    // Hide full popup
    document.getElementById('net-popup').classList.remove('show');

    // Update and show mini player
    document.getElementById('mini-player-name').textContent = currentNetData.name;
    updateMiniPlayer();
    document.getElementById('net-mini-player').classList.add('show');

    showToast('Net minimized - tap to expand');
}

// Expand from mini player to full popup
function expandNet() {
    document.getElementById('net-mini-player').classList.remove('show');
    document.getElementById('net-popup').classList.add('show');
}

// Update mini player display
function updateMiniPlayer() {
    if (!currentNetData) return;

    const speakers = currentNetData.participants?.filter(p =>
        ['host', 'co-host', 'speaker'].includes(p.role)
    ) || [];
    const listeners = currentNetData.participants?.filter(p => p.role === 'listener') || [];

    // Update speakers display with speaking indicators
    const speakersEl = document.getElementById('mini-player-speakers');
    speakersEl.innerHTML = speakers.slice(0, 4).map(s => {
        const isSpeakingNow = speakingUsers.has(s.username);
        return `<span class="mini-speaker${isSpeakingNow ? ' speaking' : ''}" data-username="${s.username}">${s.is_muted ? '🔇' : '🎤'} ${s.username}</span>`;
    }).join('');

    if (speakers.length > 4) {
        speakersEl.innerHTML += `<span class="mini-speaker">+${speakers.length - 4}</span>`;
    }

    // Update stats
    document.getElementById('mini-player-stats').textContent =
        `${speakers.length} speaker${speakers.length !== 1 ? 's' : ''} · ${listeners.length} listener${listeners.length !== 1 ? 's' : ''}`;

    // Update mute button based on current user's state
    const myParticipant = currentNetData.participants?.find(p => p.user_id === currentUser?.id);
    const muteBtn = document.getElementById('mini-player-mute');

    if (myParticipant && ['host', 'co-host', 'speaker'].includes(myParticipant.role)) {
        muteBtn.style.display = 'block';
        if (myParticipant.is_muted) {
            muteBtn.className = 'mini-player-mute muted';
            muteBtn.textContent = '🎤 UNMUTE';
        } else {
            muteBtn.className = 'mini-player-mute unmuted';
            muteBtn.textContent = '🔇 MUTE';
        }
    } else {
        muteBtn.style.display = 'none';
    }
}

// Add enter key handler for net chat
document.addEventListener('DOMContentLoaded', function() {
    const netChatInput = document.getElementById('net-chat-input');
    if (netChatInput) {
        netChatInput.addEventListener('keypress', function(e) {
            if (e.key === 'Enter') {
                sendNetMessage();
            }
        });
    }
});

// Main App Functions
function showSection(sectionName) {
    const sections = document.querySelectorAll('.section');
    sections.forEach(section => section.classList.remove('active'));

    const tabs = document.querySelectorAll('.nav-tab');
    tabs.forEach(tab => tab.classList.remove('active'));

    document.getElementById(sectionName).classList.add('active');
    event.target.classList.add('active');
}

function showProfile() {
    if (currentUser) renderProfile(currentUser, { isSelf: true });
    document.getElementById('profile-popup').classList.add('show');
}

function closeProfile(event) {
    if (!event || event.target.id === 'profile-popup' || event.target.classList.contains('profile-close')) {
        document.getElementById('profile-popup').classList.remove('show');
    }
}

document.addEventListener('DOMContentLoaded', function() {
    const messageInput = document.getElementById('message-input');
    if (messageInput) {
        messageInput.addEventListener('keypress', function(e) {
            if (e.key === 'Enter') {
                sendMessage();
            }
        });
    }

    // Close context menu on scroll
    const chatMessages = document.getElementById('chat-messages');
    if (chatMessages) {
        chatMessages.addEventListener('scroll', closeContextMenu);
    }

    // Close context menu on Escape key
    document.addEventListener('keydown', function(e) {
        if (e.key === 'Escape') {
            closeContextMenu();
        }
    });
});

setInterval(function() {
    const now = new Date();
    const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    const iso = now.toISOString();
    const timeStr = iso.slice(8, 10) + months[now.getUTCMonth()] + iso.slice(2, 4) + '_' + iso.slice(11, 13) + iso.slice(14, 16) + 'Z';

    const systemInfo = document.querySelector('.system-info');
    if (systemInfo) {
        systemInfo.innerHTML = `SYSTEM_STATUS: OPERATIONAL | LAST_SYNC: ${timeStr}`;
    }
}, 30000);

// Expose functions to global scope for inline HTML event handlers
Object.assign(window, {
    cancelImage, cancelReply,
    closeCreateChannelModal, closeCreateNetModal, closeNetRoom,
    closeNewDMModal, closeProfile, closeTerminalModal,
    contextMenuCopyText, contextMenuReact,
    contextMenuReply, copyInviteCode, createChannel, createNet,
    expandNet, generateInvite,
    handleImageSelect, joinNet, logout,
    minimizeNet, searchUsers, sendMessage, sendNetMessage,
    shareInvite, showCreateNetModal, showProfile, showMemberProfile,
    showSection, switchChannel, toggleMute, leaveNet,
    endNet, requestToSpeak, approveSpeaker, denySpeaker, demoteSpeaker,
    openCreateChannelModal, openNewDMModal, createDM,
    // Sign-in and VA verification
    handleWalletLogin, handleVerifyOTP, handleGoogleLogin, showWalletLogin,
    startVaVerification, deleteMyAccount,
});
