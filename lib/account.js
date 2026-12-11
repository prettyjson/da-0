/**
 * Permanent account deletion.
 *
 * VA requires apps using its sign-in to delete 100% of a person's data on
 * request (within 45 days) and to state how long dormant accounts are kept.
 * We delete immediately on request, and delete accounts nobody has signed
 * in to for DORMANT_MONTHS.
 */

const DORMANT_MONTHS = 24;

/**
 * Delete everything stored about a user, in one transaction.
 * Returns the ids of live nets they were in, so callers can clean up voice rooms.
 */
function deleteUserData(db, userId) {
    const run = (sql, ...args) => db.prepare(sql).run(...args);
    const ids = (sql, ...args) => db.prepare(sql).all(...args).map(r => r.id);

    const activeNets = db.prepare('SELECT net_id FROM net_participants WHERE user_id = ? AND left_at IS NULL')
        .all(userId).map(r => r.net_id);

    db.transaction(() => {
        // Direct messages: the whole conversation goes, since it only exists between the two people.
        const dmIds = ids(`SELECT c.id FROM channels c JOIN channel_members cm ON cm.channel_id = c.id
            WHERE c.type = 'dm' AND cm.user_id = ?`, userId);
        for (const id of dmIds) {
            run('DELETE FROM message_reactions WHERE message_id IN (SELECT id FROM messages WHERE channel_id = ?)', id);
            run('UPDATE messages SET reply_to_id = NULL WHERE reply_to_id IN (SELECT id FROM messages WHERE channel_id = ?)', id);
            run('DELETE FROM messages WHERE channel_id = ?', id);
            run('DELETE FROM channel_members WHERE channel_id = ?', id);
            run('DELETE FROM channels WHERE id = ?', id);
        }

        // Their messages elsewhere. Replies by others stay, minus the quote.
        run('DELETE FROM message_reactions WHERE user_id = ?', userId);
        run('DELETE FROM message_reactions WHERE message_id IN (SELECT id FROM messages WHERE user_id = ?)', userId);
        run('UPDATE messages SET reply_to_id = NULL WHERE reply_to_id IN (SELECT id FROM messages WHERE user_id = ?)', userId);
        run('DELETE FROM messages WHERE user_id = ?', userId);
        run('DELETE FROM channel_members WHERE user_id = ?', userId);
        run('UPDATE channels SET created_by = NULL WHERE created_by = ?', userId);

        // Nets they hosted, with everything said in them.
        const hosted = ids('SELECT id FROM nets WHERE host_id = ?', userId);
        for (const id of hosted) {
            run('DELETE FROM net_messages WHERE net_id = ?', id);
            run('DELETE FROM speak_requests WHERE net_id = ?', id);
            run('DELETE FROM net_participants WHERE net_id = ?', id);
            run('DELETE FROM nets WHERE id = ?', id);
        }
        run('DELETE FROM net_messages WHERE user_id = ?', userId);
        run('DELETE FROM speak_requests WHERE user_id = ?', userId);
        run('UPDATE speak_requests SET resolved_by = NULL WHERE resolved_by = ?', userId);
        run('DELETE FROM net_participants WHERE user_id = ?', userId);

        // Invites and referral links
        run('DELETE FROM invites WHERE created_by = ?', userId);
        run('UPDATE invites SET used_by = NULL WHERE used_by = ?', userId);
        run('UPDATE users SET referred_by = NULL WHERE referred_by = ?', userId);

        // Legacy tables from the crypto prototype
        run('DELETE FROM user_votes WHERE user_id = ?', userId);
        run('DELETE FROM user_badges WHERE user_id = ?', userId);

        run('DELETE FROM service_profiles WHERE user_id = ?', userId);
        run('DELETE FROM users WHERE id = ?', userId);
    })();

    return { activeNets };
}

/** Users nobody has signed in as for DORMANT_MONTHS. */
function findDormantUsers(db, now = new Date()) {
    const cutoff = new Date(now);
    cutoff.setUTCMonth(cutoff.getUTCMonth() - DORMANT_MONTHS);
    return db.prepare(`SELECT id, auth_subject FROM users
        WHERE auth_subject IS NOT NULL AND COALESCE(last_seen_at, created_at) < ?`).all(cutoff.toISOString());
}

module.exports = { DORMANT_MONTHS, deleteUserData, findDormantUsers };
