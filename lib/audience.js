/**
 * Audience rules for channels and nets.
 *
 * A rule is a JSON object; every key present must match (AND), and the values
 * inside an array are alternatives (OR). An empty or missing rule means every
 * verified member.
 *
 *   { "rank_groups": ["officer", "warrant"] }            officers only
 *   { "branches": ["army"], "combat": true }              Army combat veterans
 *   { "components": ["reserve", "guard"] }                Guard and Reserve
 *   { "retired": true, "honorable": true }
 */

const { BRANCHES, RANK_GROUPS, COMPONENTS, ERA_LABELS } = require('./service-profile');

const LIST_KEYS = {
    branches: Object.keys(BRANCHES),
    rank_groups: Object.keys(RANK_GROUPS),
    components: Object.keys(COMPONENTS),
    eras: Object.keys(ERA_LABELS),
};
const FLAG_KEYS = ['combat', 'retired', 'honorable'];

/** Validate and normalise a client-supplied rule. Throws on anything unknown. */
function normalizeAudience(input) {
    if (input == null || input === '') return null;
    const raw = typeof input === 'string' ? JSON.parse(input) : input;
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Audience must be an object');

    const out = {};
    for (const [key, value] of Object.entries(raw)) {
        if (LIST_KEYS[key]) {
            const list = (Array.isArray(value) ? value : [value]).filter(v => v != null && v !== '');
            for (const v of list) {
                if (!LIST_KEYS[key].includes(v)) throw new Error(`Unknown ${key} value: ${v}`);
            }
            if (list.length) out[key] = [...new Set(list)];
        } else if (FLAG_KEYS.includes(key)) {
            if (value === true) out[key] = true;
            else if (value !== false && value != null) throw new Error(`${key} must be true or false`);
        } else {
            throw new Error(`Unknown audience key: ${key}`);
        }
    }
    return Object.keys(out).length ? out : null;
}

function parseStored(audience) {
    if (!audience) return null;
    if (typeof audience === 'object') return audience;
    try { return JSON.parse(audience); } catch { return null; }
}

const intersects = (a = [], b = []) => a.some(x => b.includes(x));

/** Does a member's service profile satisfy the rule? No profile never matches a rule. */
function matchesAudience(profile, audience) {
    const rule = parseStored(audience);
    if (!rule || Object.keys(rule).length === 0) return true;
    if (!profile) return false;

    if (rule.branches && !intersects(profile.branches, rule.branches)) return false;
    if (rule.rank_groups && !rule.rank_groups.includes(profile.rank_group)) return false;
    if (rule.components && !intersects(profile.components, rule.components)) return false;
    if (rule.eras && !intersects(profile.eras, rule.eras)) return false;
    if (rule.combat && profile.combat !== true) return false;
    if (rule.retired && profile.retired !== true) return false;
    if (rule.honorable && profile.honorable !== true) return false;
    return true;
}

/** Short label for the UI, e.g. "OFFICERS · ARMY · COMBAT". */
function describeAudience(audience) {
    const rule = parseStored(audience);
    if (!rule) return 'ALL MEMBERS';
    const parts = [];
    if (rule.rank_groups) parts.push(rule.rank_groups.map(g => RANK_GROUPS[g]).join(' / '));
    if (rule.branches) parts.push(rule.branches.map(b => BRANCHES[b]).join(' / '));
    if (rule.components) parts.push(rule.components.map(c => COMPONENTS[c]).join(' / '));
    if (rule.eras) parts.push(rule.eras.map(e => ERA_LABELS[e]).join(' / '));
    if (rule.combat) parts.push('Combat');
    if (rule.retired) parts.push('Retired');
    if (rule.honorable) parts.push('Honorable');
    return parts.join(' · ').toUpperCase();
}

module.exports = { normalizeAudience, matchesAudience, describeAudience, parseStored, LIST_KEYS };
