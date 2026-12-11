/**
 * Turns a VA Veteran Service History response into the profile attributes
 * the club uses for display and for gating channels and nets.
 *
 * Input shape (VA Service History and Eligibility API v2, GET /service_history):
 *   { data: [{ attributes: { branch_of_service, component_of_service, service_type,
 *       start_date, end_date, pay_grade, discharge_status, separation_reason,
 *       service_episode_combat_pay, deployments: [{ start_date, end_date, location }] } }],
 *     military_summary: { active_duty_status, combat_service_indicator, ... } }
 */

const BRANCHES = {
    army: 'Army',
    navy: 'Navy',
    air_force: 'Air Force',
    marine_corps: 'Marine Corps',
    coast_guard: 'Coast Guard',
    space_force: 'Space Force',
};

const RANK_GROUPS = {
    officer: 'Officer',
    warrant: 'Warrant Officer',
    nco: 'NCO / Petty Officer',
    junior_enlisted: 'Junior Enlisted',
};

const COMPONENTS = {
    active: 'Active',
    reserve: 'Reserve',
    guard: 'National Guard',
};

// Wartime periods, simplified from 38 CFR 3.2. Gulf War is split at 9/11 so the
// two generations can have their own communities.
const ERAS = [
    { key: 'wwii', label: 'WWII', start: '1941-12-07', end: '1946-12-31' },
    { key: 'korea', label: 'Korea', start: '1950-06-27', end: '1955-01-31' },
    { key: 'vietnam', label: 'Vietnam', start: '1964-08-05', end: '1975-05-07' },
    { key: 'gulf_war', label: 'Gulf War', start: '1990-08-02', end: '2001-09-10' },
    { key: 'post_911', label: 'Post-9/11', start: '2001-09-11', end: '9999-12-31' },
];
const ERA_LABELS = Object.fromEntries([...ERAS.map(e => [e.key, e.label]), ['peacetime', 'Peacetime']]);

const HONORABLE = new Set(['honorable', 'honorable-absence-of-negative-report']);
const DISCHARGE_CATEGORY = {
    'honorable': 'honorable',
    'honorable-absence-of-negative-report': 'honorable',
    'general': 'general',
    'other-than-honorable': 'other_than_honorable',
    'bad-conduct': 'bad_conduct',
    'dishonorable': 'dishonorable',
    'honorable-for-va-purposes': 'honorable_for_va_purposes',
    'dishonorable-for-va-purposes': 'dishonorable_for_va_purposes',
    'uncharacterized': 'uncharacterized',
    'unknown': 'unknown',
};

// [abbreviation, title] by pay grade, per branch.
const ARMY = {
    E1: ['PV1', 'Private'], E2: ['PV2', 'Private'], E3: ['PFC', 'Private First Class'],
    E4: ['SPC', 'Specialist'], E5: ['SGT', 'Sergeant'], E6: ['SSG', 'Staff Sergeant'],
    E7: ['SFC', 'Sergeant First Class'], E8: ['MSG', 'Master Sergeant'], E9: ['SGM', 'Sergeant Major'],
    W1: ['WO1', 'Warrant Officer 1'], W2: ['CW2', 'Chief Warrant Officer 2'], W3: ['CW3', 'Chief Warrant Officer 3'],
    W4: ['CW4', 'Chief Warrant Officer 4'], W5: ['CW5', 'Chief Warrant Officer 5'],
    O1: ['2LT', 'Second Lieutenant'], O2: ['1LT', 'First Lieutenant'], O3: ['CPT', 'Captain'],
    O4: ['MAJ', 'Major'], O5: ['LTC', 'Lieutenant Colonel'], O6: ['COL', 'Colonel'],
    O7: ['BG', 'Brigadier General'], O8: ['MG', 'Major General'], O9: ['LTG', 'Lieutenant General'], O10: ['GEN', 'General'],
};
const MARINES = {
    E1: ['Pvt', 'Private'], E2: ['PFC', 'Private First Class'], E3: ['LCpl', 'Lance Corporal'],
    E4: ['Cpl', 'Corporal'], E5: ['Sgt', 'Sergeant'], E6: ['SSgt', 'Staff Sergeant'],
    E7: ['GySgt', 'Gunnery Sergeant'], E8: ['MSgt', 'Master Sergeant'], E9: ['MGySgt', 'Master Gunnery Sergeant'],
    W1: ['WO', 'Warrant Officer'], W2: ['CWO2', 'Chief Warrant Officer 2'], W3: ['CWO3', 'Chief Warrant Officer 3'],
    W4: ['CWO4', 'Chief Warrant Officer 4'], W5: ['CWO5', 'Chief Warrant Officer 5'],
    O1: ['2ndLt', 'Second Lieutenant'], O2: ['1stLt', 'First Lieutenant'], O3: ['Capt', 'Captain'],
    O4: ['Maj', 'Major'], O5: ['LtCol', 'Lieutenant Colonel'], O6: ['Col', 'Colonel'],
    O7: ['BGen', 'Brigadier General'], O8: ['MajGen', 'Major General'], O9: ['LtGen', 'Lieutenant General'], O10: ['Gen', 'General'],
};
const SEA_SERVICE = {
    E1: ['SR', 'Seaman Recruit'], E2: ['SA', 'Seaman Apprentice'], E3: ['SN', 'Seaman'],
    E4: ['PO3', 'Petty Officer Third Class'], E5: ['PO2', 'Petty Officer Second Class'], E6: ['PO1', 'Petty Officer First Class'],
    E7: ['CPO', 'Chief Petty Officer'], E8: ['SCPO', 'Senior Chief Petty Officer'], E9: ['MCPO', 'Master Chief Petty Officer'],
    W1: ['WO1', 'Warrant Officer 1'], W2: ['CWO2', 'Chief Warrant Officer 2'], W3: ['CWO3', 'Chief Warrant Officer 3'],
    W4: ['CWO4', 'Chief Warrant Officer 4'], W5: ['CWO5', 'Chief Warrant Officer 5'],
    O1: ['ENS', 'Ensign'], O2: ['LTJG', 'Lieutenant (Junior Grade)'], O3: ['LT', 'Lieutenant'],
    O4: ['LCDR', 'Lieutenant Commander'], O5: ['CDR', 'Commander'], O6: ['CAPT', 'Captain'],
    O7: ['RDML', 'Rear Admiral (Lower Half)'], O8: ['RADM', 'Rear Admiral'], O9: ['VADM', 'Vice Admiral'], O10: ['ADM', 'Admiral'],
};
const AIR_OFFICERS = {
    O1: ['2d Lt', 'Second Lieutenant'], O2: ['1st Lt', 'First Lieutenant'], O3: ['Capt', 'Captain'],
    O4: ['Maj', 'Major'], O5: ['Lt Col', 'Lieutenant Colonel'], O6: ['Col', 'Colonel'],
    O7: ['Brig Gen', 'Brigadier General'], O8: ['Maj Gen', 'Major General'], O9: ['Lt Gen', 'Lieutenant General'], O10: ['Gen', 'General'],
    W1: ['WO', 'Warrant Officer'], W2: ['CWO2', 'Chief Warrant Officer 2'], W3: ['CWO3', 'Chief Warrant Officer 3'],
    W4: ['CWO4', 'Chief Warrant Officer 4'], W5: ['CWO5', 'Chief Warrant Officer 5'],
};
const AIR_FORCE = {
    E1: ['AB', 'Airman Basic'], E2: ['Amn', 'Airman'], E3: ['A1C', 'Airman First Class'],
    E4: ['SrA', 'Senior Airman'], E5: ['SSgt', 'Staff Sergeant'], E6: ['TSgt', 'Technical Sergeant'],
    E7: ['MSgt', 'Master Sergeant'], E8: ['SMSgt', 'Senior Master Sergeant'], E9: ['CMSgt', 'Chief Master Sergeant'],
    ...AIR_OFFICERS,
};
const SPACE_FORCE = {
    E1: ['Spc1', 'Specialist 1'], E2: ['Spc2', 'Specialist 2'], E3: ['Spc3', 'Specialist 3'],
    E4: ['Spc4', 'Specialist 4'], E5: ['Sgt', 'Sergeant'], E6: ['TSgt', 'Technical Sergeant'],
    E7: ['MSgt', 'Master Sergeant'], E8: ['SMSgt', 'Senior Master Sergeant'], E9: ['CMSgt', 'Chief Master Sergeant'],
    ...AIR_OFFICERS,
};
const RANKS_BY_BRANCH = {
    army: ARMY, marine_corps: MARINES, navy: SEA_SERVICE, coast_guard: SEA_SERVICE,
    air_force: AIR_FORCE, space_force: SPACE_FORCE,
};

// Common deployment locations (ISO 3166-1 alpha-3). Anything else shows its code.
const COUNTRIES = {
    AFG: 'Afghanistan', IRQ: 'Iraq', KWT: 'Kuwait', SAU: 'Saudi Arabia', QAT: 'Qatar', BHR: 'Bahrain',
    ARE: 'UAE', OMN: 'Oman', JOR: 'Jordan', SYR: 'Syria', YEM: 'Yemen', DJI: 'Djibouti', SOM: 'Somalia',
    KOR: 'South Korea', JPN: 'Japan', DEU: 'Germany', ITA: 'Italy', ESP: 'Spain', GBR: 'United Kingdom',
    BIH: 'Bosnia', SRB: 'Serbia', XKX: 'Kosovo', HRV: 'Croatia', VNM: 'Vietnam', THA: 'Thailand',
    PHL: 'Philippines', PAN: 'Panama', HTI: 'Haiti', GRD: 'Grenada', LBN: 'Lebanon', TUR: 'Turkey',
    EGY: 'Egypt', ISR: 'Israel', PAK: 'Pakistan', UZB: 'Uzbekistan', KGZ: 'Kyrgyzstan', POL: 'Poland',
    ROU: 'Romania', BGR: 'Bulgaria', LTU: 'Lithuania', EST: 'Estonia', LVA: 'Latvia', HND: 'Honduras',
    COL: 'Colombia', GTM: 'Guatemala', LBR: 'Liberia', NER: 'Niger', MLI: 'Mali', KEN: 'Kenya', GRL: 'Greenland',
};

function normalizeBranch(raw) {
    const s = String(raw || '').toLowerCase();
    if (/marine/.test(s)) return 'marine_corps';
    if (/coast\s*guard/.test(s)) return 'coast_guard';
    if (/space/.test(s)) return 'space_force';
    if (/air/.test(s)) return 'air_force';
    if (/navy|naval/.test(s)) return 'navy';
    if (/army/.test(s)) return 'army';
    return null; // e.g. a bare "National Guard" or "Reserves" with no service named
}

function normalizeComponent(attrs) {
    const s = `${attrs.component_of_service || ''} ${attrs.branch_of_service || ''}`
        .toLowerCase()
        .replace(/coast\s*guard/g, ''); // Coast Guard is a branch, not the Guard component
    if (/guard/.test(s)) return 'guard';
    if (/reserve/.test(s)) return 'reserve';
    return 'active';
}

/** "E05" -> { plan: 'E', grade: 5 }. Returns null for anything unrecognised. */
function parsePayGrade(raw) {
    const m = String(raw || '').trim().toUpperCase().match(/^([EOWC])-?0?(\d{1,2})$/);
    if (!m) return null;
    const grade = parseInt(m[2], 10);
    if (grade < 1 || grade > 10) return null;
    return { plan: m[1], grade };
}

function rankGroupFor(pg) {
    if (!pg) return null;
    if (pg.plan === 'O') return 'officer';
    if (pg.plan === 'W') return 'warrant';
    if (pg.plan === 'E') return pg.grade >= 5 ? 'nco' : 'junior_enlisted';
    return null; // cadet / commissioned corps
}

// Higher is senior. Officers outrank warrants outrank enlisted regardless of number.
function seniority(pg) {
    if (!pg) return -1;
    const base = { E: 0, W: 100, O: 200, C: -1 }[pg.plan];
    return base < 0 ? -1 : base + pg.grade;
}

function rankFor(branch, pg) {
    if (!pg) return { code: null, abbrev: null, title: null };
    const code = `${pg.plan}-${pg.grade}`;
    const table = RANKS_BY_BRANCH[branch];
    const entry = table && table[`${pg.plan}${pg.grade}`];
    if (!entry) return { code, abbrev: code, title: code };
    return { code, abbrev: entry[0], title: entry[1] };
}

function isoDate(s) {
    return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

function erasFor(episodes, today) {
    const found = new Set();
    for (const ep of episodes) {
        if (!ep.start) continue;
        const end = ep.end || today;
        for (const era of ERAS) {
            if (ep.start <= era.end && end >= era.start) found.add(era.key);
        }
    }
    if (found.size === 0 && episodes.some(e => e.start)) found.add('peacetime');
    return ERAS.map(e => e.key).concat('peacetime').filter(k => found.has(k));
}

/**
 * Build the profile. `status` is the optional /status response (Title 38).
 * Returns null when VA has no service episodes, which sends the member to the waitlist.
 */
function buildServiceProfile(serviceHistory, status, { today = new Date().toISOString().slice(0, 10) } = {}) {
    const rawEpisodes = Array.isArray(serviceHistory?.data) ? serviceHistory.data : [];
    const summary = serviceHistory?.military_summary || {};

    const episodes = rawEpisodes
        .map(e => e?.attributes || {})
        .map(a => {
            const pg = parsePayGrade(a.pay_grade);
            return {
                branch: normalizeBranch(a.branch_of_service),
                branch_raw: a.branch_of_service || null,
                component: normalizeComponent(a),
                service_type: a.service_type || null,
                start: isoDate(a.start_date),
                end: isoDate(a.end_date),
                pay_grade: pg ? `${pg.plan}-${pg.grade}` : null,
                _pg: pg,
                discharge: a.discharge_status || null,
                retirement: /retire/i.test(a.separation_reason || ''),
                combat_pay: a.service_episode_combat_pay === true,
                deployments: (Array.isArray(a.deployments) ? a.deployments : []).map(d => ({
                    location: String(d.location || '').toUpperCase() || null,
                    start: isoDate(d.start_date),
                    end: isoDate(d.end_date),
                })),
            };
        })
        .sort((x, y) => String(x.start || '').localeCompare(String(y.start || '')));

    if (episodes.length === 0) return null;

    // Highest grade held, and the branch it was held in.
    let top = null;
    for (const ep of episodes) {
        if (!top || seniority(ep._pg) > seniority(top._pg)) top = ep;
    }
    const latest = episodes[episodes.length - 1];
    const branches = [...new Set(episodes.map(e => e.branch).filter(Boolean))];
    const branch = top?.branch || latest.branch || branches[0] || null;
    const components = [...new Set(episodes.map(e => e.component))];

    const currentlyServing = String(summary.active_duty_status).toLowerCase() === 'true'
        || episodes.some(e => !e.end || e.end > today);

    // Character of service comes from the most recent completed episode.
    const completed = episodes.filter(e => e.end && e.end <= today);
    const lastCompleted = completed[completed.length - 1] || null;
    const dischargeCategory = lastCompleted
        ? (DISCHARGE_CATEGORY[lastCompleted.discharge] || 'unknown')
        : 'still_serving';

    const deployments = episodes.flatMap(e => e.deployments).filter(d => d.location);
    const rank = rankFor(branch, top?._pg);
    const starts = episodes.map(e => e.start).filter(Boolean).sort();
    const ends = episodes.map(e => e.end).filter(Boolean).sort();

    const statusAttrs = status?.data?.attributes || {};
    const title38 = statusAttrs.veteran_status === 'confirmed'
        ? 'confirmed'
        : (statusAttrs.veteran_status ? 'not_confirmed' : 'unknown');

    return {
        branch,
        branches,
        component: latest.component,
        components,
        pay_grade: top?.pay_grade || null,
        rank_group: rankGroupFor(top?._pg),
        rank_abbrev: rank.abbrev,
        rank_title: rank.title,
        combat: summary.combat_service_indicator === true || episodes.some(e => e.combat_pay),
        retired: episodes.some(e => e.retirement),
        currently_serving: currentlyServing,
        honorable: !!lastCompleted && HONORABLE.has(lastCompleted.discharge),
        discharge_category: dischargeCategory,
        title38_status: title38,
        title38_reason: statusAttrs.not_confirmed_reason || null,
        service_start: starts[0] || null,
        service_end: currentlyServing ? null : (ends[ends.length - 1] || null),
        eras: erasFor(episodes, today),
        deployments,
        episodes: episodes.map(({ _pg, deployments: _d, ...rest }) => rest),
    };
}

/** The subset other members may see. Character of service and Title 38 stay private. */
function publicProfile(p) {
    if (!p) return null;
    return {
        branch: p.branch,
        branch_label: BRANCHES[p.branch] || null,
        branches: p.branches,
        component: p.component,
        components: p.components,
        rank_group: p.rank_group,
        rank_abbrev: p.rank_abbrev,
        rank_title: p.rank_title,
        pay_grade: p.pay_grade,
        combat: p.combat,
        retired: p.retired,
        currently_serving: p.currently_serving,
        service_start: p.service_start,
        service_end: p.service_end,
        eras: p.eras,
        deployments: (p.deployments || []).map(d => ({ ...d, country: COUNTRIES[d.location] || d.location })),
        verified_at: p.verified_at || null,
    };
}

module.exports = {
    BRANCHES, RANK_GROUPS, COMPONENTS, ERA_LABELS, COUNTRIES,
    buildServiceProfile, publicProfile, parsePayGrade, normalizeBranch, rankFor,
};
