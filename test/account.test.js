const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Fresh database with the demo members, messages and DMs
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oclub-test-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
process.env.SEED_DEMO = 'true';
const { initDatabase } = require('../db/init');
const { deleteUserData, findDormantUsers, DORMANT_MONTHS } = require('../lib/account');

const db = initDatabase();
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Every column in the database that can point at a user. */
const USER_COLUMNS = [
    ['users', 'id'], ['users', 'referred_by'], ['service_profiles', 'user_id'], ['messages', 'user_id'],
    ['message_reactions', 'user_id'], ['channel_members', 'user_id'], ['channels', 'created_by'],
    ['invites', 'created_by'], ['invites', 'used_by'], ['nets', 'host_id'], ['net_participants', 'user_id'],
    ['speak_requests', 'user_id'], ['speak_requests', 'resolved_by'], ['net_messages', 'user_id'],
    ['user_votes', 'user_id'], ['user_badges', 'user_id'],
];

function rowsPointingAt(userId) {
    return USER_COLUMNS
        .map(([table, col]) => [`${table}.${col}`, db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ?`).get(userId).n])
        .filter(([, n]) => n > 0);
}

test('every table that references users is covered by the deletion check', () => {
    const covered = new Set(USER_COLUMNS.map(([t, c]) => `${t}.${c}`));
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
    for (const table of tables) {
        for (const fk of db.prepare(`PRAGMA foreign_key_list(${table})`).all()) {
            if (fk.table === 'users') assert.ok(covered.has(`${table}.${fk.from}`), `${table}.${fk.from} not checked`);
        }
    }
});

test('deleting a member removes every row about them, including their DMs and hosted nets', () => {
    const hayes = db.prepare("SELECT id FROM users WHERE username = 'COL_HAYES_R'").get().id;
    const martinez = db.prepare("SELECT id FROM users WHERE username = 'SGT_MARTINEZ_J'").get().id;
    const now = new Date().toISOString();

    // Give Hayes some of everything
    const netId = db.prepare(`INSERT INTO nets (name, host_id, status, started_at) VALUES ('HAYES_NET', ?, 'live', ?)`).run(hayes, now).lastInsertRowid;
    db.prepare(`INSERT INTO net_participants (net_id, user_id, role, is_muted) VALUES (?, ?, 'host', 0)`).run(netId, hayes);
    db.prepare(`INSERT INTO net_participants (net_id, user_id, role, is_muted) VALUES (?, ?, 'listener', 1)`).run(netId, martinez);
    db.prepare(`INSERT INTO net_messages (net_id, user_id, content, timestamp) VALUES (?, ?, 'hi', ?)`).run(netId, martinez, now);
    db.prepare(`INSERT INTO speak_requests (net_id, user_id, status, resolved_by) VALUES (?, ?, 'approved', ?)`).run(netId, martinez, hayes);
    db.prepare(`INSERT INTO invites (code, created_by, used_by, created_at) VALUES ('VET-TEST01', ?, ?, ?)`).run(hayes, martinez, now);
    db.prepare(`UPDATE users SET referred_by = ? WHERE id = ?`).run(hayes, martinez);
    const general = db.prepare("SELECT id FROM channels WHERE name = 'GENERAL'").get().id;
    const hayesMsg = db.prepare(`INSERT INTO messages (channel_id, user_id, content, timestamp) VALUES (?, ?, 'orig', ?)`).run(general, hayes, now).lastInsertRowid;
    const reply = db.prepare(`INSERT INTO messages (channel_id, user_id, content, reply_to_id, timestamp) VALUES (?, ?, 'reply', ?, ?)`)
        .run(general, martinez, hayesMsg, now).lastInsertRowid;
    db.prepare(`INSERT INTO message_reactions (message_id, user_id, emoji) VALUES (?, ?, '👍')`).run(reply, hayes);

    const dmIds = db.prepare(`SELECT c.id FROM channels c JOIN channel_members cm ON cm.channel_id = c.id
        WHERE c.type = 'dm' AND cm.user_id = ?`).all(hayes).map(r => r.id);
    assert.ok(dmIds.length > 0, 'demo data should include a DM');
    assert.ok(rowsPointingAt(hayes).length > 5);

    const { activeNets } = deleteUserData(db, hayes);

    assert.deepEqual(activeNets, [netId]);
    assert.deepEqual(rowsPointingAt(hayes), []);
    for (const id of dmIds) {
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM channels WHERE id = ?').get(id).n, 0);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?').get(id).n, 0);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nets WHERE id = ?').get(netId).n, 0);
    // The other member keeps their reply, minus the quote, and their account
    const kept = db.prepare('SELECT * FROM messages WHERE id = ?').get(reply);
    assert.equal(kept.reply_to_id, null);
    const m = db.prepare('SELECT referred_by FROM users WHERE id = ?').get(martinez);
    assert.equal(m.referred_by, null);
});

test(`accounts unused for ${DORMANT_MONTHS} months are found for deletion`, () => {
    const now = new Date('2026-12-10T00:00:00Z');
    const old = new Date(now); old.setUTCMonth(old.getUTCMonth() - DORMANT_MONTHS - 1);
    const recent = new Date(now); recent.setUTCMonth(recent.getUTCMonth() - DORMANT_MONTHS + 1);
    const add = (name, seen) => db.prepare(`INSERT INTO users (username, auth_subject, last_seen_at) VALUES (?, ?, ?)`)
        .run(name, `dev:${name}@x.test`, seen.toISOString()).lastInsertRowid;
    const dormant = add('DORMANT_ONE', old);
    const active = add('ACTIVE_ONE', recent);

    const found = findDormantUsers(db, now).map(u => u.id);
    assert.ok(found.includes(dormant));
    assert.ok(!found.includes(active));
});
