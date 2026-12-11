const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

// On Railway, mount a volume and point DATABASE_PATH at it (e.g. /data/oclub.db).
// Without that the file lives in the container and is wiped on every deploy.
const DB_PATH = process.env.DATABASE_PATH || path.join(__dirname, 'vetnet.db');
const isProduction = process.env.NODE_ENV === 'production';
const SEED_DEMO = process.env.SEED_DEMO
    ? process.env.SEED_DEMO === 'true'
    : !isProduction;

let db = null;

function getDatabase() {
    if (!db) {
        fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
        db = new Database(DB_PATH);
        db.pragma('journal_mode = WAL');
        db.pragma('foreign_keys = ON');
    }
    return db;
}

function addColumn(table, column, definition) {
    const cols = getDatabase().prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
    if (!cols.includes(column)) {
        getDatabase().exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
}

function migrate() {
    const d = getDatabase();
    d.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

    addColumn('messages', 'reply_to_id', 'INTEGER DEFAULT NULL');
    addColumn('messages', 'attachment_url', 'TEXT DEFAULT NULL');
    addColumn('messages', 'attachment_type', 'TEXT DEFAULT NULL');

    // Login identity and VA verification state
    addColumn('users', 'auth_subject', 'TEXT');
    addColumn('users', 'verification_status', "TEXT DEFAULT 'unverified'"); // unverified | verified | waitlist
    addColumn('users', 'verified_at', 'TEXT');
    addColumn('users', 'va_identity_hash', 'TEXT');
    addColumn('users', 'waitlist_reason', 'TEXT');
    addColumn('users', 'waitlisted_at', 'TEXT');
    addColumn('users', 'last_seen_at', 'TEXT'); // drives the dormant-account deletion
    d.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_auth_subject ON users(auth_subject) WHERE auth_subject IS NOT NULL');
    d.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_va_identity ON users(va_identity_hash) WHERE va_identity_hash IS NOT NULL');

    // Audience rules (JSON) for gated channels and nets
    addColumn('channels', 'audience', 'TEXT');
    addColumn('channels', 'created_by', 'INTEGER');
    addColumn('nets', 'audience', 'TEXT');

    // Older databases seeded the clubs without rules; gate them now.
    d.prepare(`UPDATE channels SET audience = ? WHERE name = 'OFFICERS_CLUB' AND type = 'channel' AND audience IS NULL`)
        .run(JSON.stringify({ rank_groups: ['officer', 'warrant'] }));
    d.prepare(`UPDATE channels SET audience = ? WHERE name = 'NCO_CLUB' AND type = 'channel' AND audience IS NULL`)
        .run(JSON.stringify({ rank_groups: ['nco'] }));
}

// Channels every deployment starts with.
const CORE_CHANNELS = [
    ['GENERAL', null],
    ['OFFICERS_CLUB', { rank_groups: ['officer', 'warrant'] }],
    ['NCO_CLUB', { rank_groups: ['nco'] }],
    ['COMBAT_VETS', { combat: true }],
    ['GUARD_AND_RESERVE', { components: ['reserve', 'guard'] }],
    ['RETIREES', { retired: true }],
    ['ARMY', { branches: ['army'] }],
    ['NAVY', { branches: ['navy'] }],
    ['AIR_FORCE', { branches: ['air_force'] }],
    ['MARINES', { branches: ['marine_corps'] }],
    ['COAST_GUARD', { branches: ['coast_guard'] }],
    ['SPACE_FORCE', { branches: ['space_force'] }],
];

function seedCore() {
    const d = getDatabase();
    const count = d.prepare("SELECT COUNT(*) AS n FROM channels WHERE type = 'channel'").get().n;
    if (count > 0) return;
    const insert = d.prepare(`INSERT INTO channels (name, type, is_private, member_count, audience, created_at)
        VALUES (?, 'channel', 0, 0, ?, ?)`);
    const now = new Date().toISOString();
    for (const [name, audience] of CORE_CHANNELS) {
        insert.run(name, audience ? JSON.stringify(audience) : null, now);
    }
    console.log(`Seeded ${CORE_CHANNELS.length} core channels`);
}

// ---- demo data (local development only unless SEED_DEMO=true) ----------------------

// [username, email, branch, pay grade, rank group, abbrev, title, combat, retired, component, start, end, deployments]
const DEMO_MEMBERS = [
    ['COL_HAYES_R', 'hayes.r@vetnet.mil', 'army', 'O-6', 'officer', 'COL', 'Colonel', 1, 1, 'active', '1995-06-01', '2020-06-30', ['IRQ', 'AFG']],
    ['MAJ_CHEN_L', 'chen.l@vetnet.mil', 'army', 'O-4', 'officer', 'MAJ', 'Major', 1, 0, 'active', '2005-05-20', '2022-05-19', ['AFG']],
    ['SGTMAJ_RODRIGUEZ', 'rodriguez@vetnet.mil', 'marine_corps', 'E-9', 'nco', 'SgtMaj', 'Sergeant Major', 1, 1, 'active', '1998-07-01', '2023-06-30', ['IRQ', 'AFG', 'SYR']],
    ['LCDR_PATEL_K', 'patel.k@vetnet.mil', 'navy', 'O-4', 'officer', 'LCDR', 'Lieutenant Commander', 1, 0, 'active', '2008-05-23', '2023-05-22', ['IRQ']],
    ['CPT_WILLIAMS_M', 'williams.m@vetnet.mil', 'army', 'O-3', 'officer', 'CPT', 'Captain', 1, 0, 'active', '2012-05-25', '2022-05-24', ['AFG']],
    ['SSG_JOHNSON_T', 'johnson.t@vetnet.mil', 'army', 'E-6', 'nco', 'SSG', 'Staff Sergeant', 1, 0, 'active', '2010-01-11', '2021-01-10', ['AFG', 'IRQ']],
    ['1LT_ANDERSON_C', 'anderson.c@vetnet.mil', 'army', 'O-2', 'officer', '1LT', 'First Lieutenant', 1, 0, 'active', '2018-05-26', '2023-05-25', ['IRQ']],
    ['SGT_MARTINEZ_J', 'martinez.j@vetnet.mil', 'army', 'E-5', 'nco', 'SGT', 'Sergeant', 1, 0, 'active', '2018-03-05', '2023-03-04', ['AFG']],
    ['SGT_THOMPSON_A', 'thompson.a@vetnet.mil', 'army', 'E-5', 'nco', 'SGT', 'Sergeant', 1, 0, 'guard', '2016-08-01', '2022-07-31', ['IRQ']],
    ['CPL_MARTINEZ_R', 'martinez.r@vetnet.mil', 'marine_corps', 'E-4', 'junior_enlisted', 'Cpl', 'Corporal', 0, 0, 'active', '2019-06-10', '2023-06-09', []],
    ['SFC_RODRIGUEZ_J', 'rodriguez.j@vetnet.mil', 'army', 'E-7', 'nco', 'SFC', 'Sergeant First Class', 1, 0, 'active', '2005-02-14', '2020-02-13', ['AFG', 'IRQ']],
    ['CPL_DAVIS_M', 'davis.m@vetnet.mil', 'marine_corps', 'E-4', 'junior_enlisted', 'Cpl', 'Corporal', 0, 0, 'reserve', '2020-01-06', '2024-01-05', []],
    ['LTC_BLACKWOOD', 'blackwood@vetnet.mil', 'army', 'O-5', 'officer', 'LTC', 'Lieutenant Colonel', 0, 1, 'active', '2000-05-27', '2022-05-31', []],
    ['MAJ_OYELARAN', 'oyelaran@vetnet.mil', 'air_force', 'O-4', 'officer', 'Maj', 'Major', 0, 0, 'active', '2008-06-01', '2023-05-31', ['QAT']],
    ['CW3_NAKASHIMA', 'nakashima@vetnet.mil', 'army', 'W-3', 'warrant', 'CW3', 'Chief Warrant Officer 3', 1, 1, 'guard', '1999-03-01', '2021-02-28', ['KWT', 'IRQ']],
    ['PO2_CHEN_K', 'chen.k@vetnet.mil', 'coast_guard', 'E-5', 'nco', 'PO2', 'Petty Officer Second Class', 0, 0, 'active', '2012-08-20', '2022-08-19', []],
];

function erasForRange(start, end) {
    const eras = [];
    if (start <= '2001-09-10' && end >= '1990-08-02') eras.push('gulf_war');
    if (end >= '2001-09-11') eras.push('post_911');
    return eras.length ? eras : ['peacetime'];
}

function seedDemo() {
    const d = getDatabase();
    const exists = d.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    if (exists > 0) return;

    console.log('Seeding demo members and conversations...');
    const now = new Date().toISOString();
    const insertUser = d.prepare(`INSERT INTO users
        (username, email, rank_code, rank_title, join_date, is_online, verification_status, verified_at, stake_percentage)
        VALUES (?, ?, ?, ?, ?, ?, 'verified', ?, 0)`);
    const insertProfile = d.prepare(`INSERT INTO service_profiles
        (user_id, branch, branches, component, components, pay_grade, rank_group, rank_abbrev, rank_title,
         combat, retired, currently_serving, honorable, discharge_category, title38_status,
         service_start, service_end, eras, deployments, episodes, source, verified_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 'honorable', 'confirmed', ?, ?, ?, ?, '[]', 'demo', ?)`);

    for (const [username, email, branch, grade, group, abbrev, title, combat, retired, component, start, end, deps] of DEMO_MEMBERS) {
        const { lastInsertRowid: id } = insertUser.run(username, email, grade, abbrev, start.slice(0, 10), Math.random() > 0.4 ? 1 : 0, now);
        insertProfile.run(id, branch, JSON.stringify([branch]), component, JSON.stringify([component]), grade, group, abbrev, title,
            combat, retired, start, end, JSON.stringify(erasForRange(start, end)),
            JSON.stringify(deps.map(location => ({ location, start: null, end: null }))), now);
    }

    const userId = (name) => d.prepare('SELECT id FROM users WHERE username = ?').get(name)?.id;
    const channelId = (name) => d.prepare("SELECT id FROM channels WHERE name = ? AND type = 'channel'").get(name)?.id;
    const insertMessage = d.prepare('INSERT INTO messages (channel_id, user_id, content, timestamp) VALUES (?, ?, ?, ?)');
    const post = (channel, rows) => {
        const cid = channelId(channel);
        for (const [user, content, time] of rows) {
            const uid = userId(user);
            if (cid && uid) insertMessage.run(cid, uid, content, time);
        }
    };

    post('GENERAL', [
        ['SGT_THOMPSON_A', 'Anyone else having issues with the new benefits portal?', '2026-12-08T08:47:00Z'],
        ['LCDR_PATEL_K', '@SGT_THOMPSON_A Try clearing your browser cache, worked for me', '2026-12-08T08:49:00Z'],
        ['SFC_RODRIGUEZ_J', 'New member orientation tonight at 1900Z. All welcome to join and help', '2026-12-08T08:55:00Z'],
        ['1LT_ANDERSON_C', 'Can confirm benefits portal is working now.', '2026-12-08T08:57:00Z'],
    ]);
    post('OFFICERS_CLUB', [
        ['COL_HAYES_R', 'Morning all. Anyone hosting a transition-to-industry net this week?', '2026-12-08T08:32:00Z'],
        ['MAJ_CHEN_L', 'I can host Thursday. Bringing two folks from ops roles at a logistics company.', '2026-12-08T08:34:00Z'],
        ['CW3_NAKASHIMA', 'Count me in. Warrant perspective on the aviation side.', '2026-12-08T08:36:00Z'],
    ]);
    post('NCO_CLUB', [
        ['SFC_RODRIGUEZ_J', 'Weekly NCO net tonight. Agenda: mentorship program for new members', '2026-12-08T08:25:00Z'],
        ['SSG_JOHNSON_T', 'Junior enlisted are asking about career transition resources', '2026-12-08T08:28:00Z'],
        ['SGT_MARTINEZ_J', 'Maybe we need a dedicated channel for career advice', '2026-12-08T08:30:00Z'],
    ]);
    post('COMBAT_VETS', [
        ['SGTMAJ_RODRIGUEZ', 'Reminder: the Thursday night check-in net is open to everyone in here. No agenda.', '2026-12-08T21:00:00Z'],
        ['SSG_JOHNSON_T', "I'll be on. Bring coffee.", '2026-12-08T21:04:00Z'],
    ]);
    post('ARMY', [
        ['CPT_WILLIAMS_M', 'Army-Navy game watch net Saturday. Who is in?', '2026-12-09T15:00:00Z'],
    ]);

    // A demo DM between two members
    const a = userId('COL_HAYES_R');
    const b = userId('SGT_MARTINEZ_J');
    if (a && b) {
        const { lastInsertRowid: dm } = d.prepare(`INSERT INTO channels (name, type, is_private, member_count, created_at)
            VALUES ('DM_COL_HAYES_R', 'dm', 1, 2, ?)`).run(now);
        d.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(dm, a);
        d.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(dm, b);
        insertMessage.run(dm, a, 'Martinez, good work on the orientation brief last night.', '2026-12-08T07:45:00Z');
        insertMessage.run(dm, b, 'Thank you sir. Happy to help.', '2026-12-08T07:46:00Z');
    }

    // Treasury and stats rows used by the crypto features (off by default)
    d.prepare(`INSERT OR IGNORE INTO treasury (id, balance, member_dues, investments, pending, monthly_spending,
        operations_spending, member_services_spending, admin_spending) VALUES (1, 0, 0, 0, 0, 0, 0, 0, 0)`).run();
    d.prepare(`INSERT OR IGNORE INTO network_stats (id, total_members, annual_income, active_nodes, uptime_percentage)
        VALUES (1, 0, 0, 0, 0)`).run();
}

function initDatabase() {
    migrate();
    seedCore();
    if (SEED_DEMO) seedDemo();
    console.log(`Database ready at ${DB_PATH}${SEED_DEMO ? ' (demo data enabled)' : ''}`);
    return getDatabase();
}

module.exports = { initDatabase, getDatabase, DB_PATH, SEED_DEMO };
