const test = require('node:test');
const assert = require('node:assert/strict');
const { buildServiceProfile, publicProfile, parsePayGrade } = require('../lib/service-profile');
const { normalizeAudience, matchesAudience, describeAudience } = require('../lib/audience');
const { PERSONAS } = require('../lib/va-fixtures');

const TODAY = { today: '2026-12-10' };
const profileOf = (id) => buildServiceProfile(PERSONAS[id].history, PERSONAS[id].status, TODAY);

test('parses VA pay grades', () => {
    assert.deepEqual(parsePayGrade('W01'), { plan: 'W', grade: 1 });
    assert.deepEqual(parsePayGrade('O10'), { plan: 'O', grade: 10 });
    assert.deepEqual(parsePayGrade('E05'), { plan: 'E', grade: 5 });
    assert.equal(parsePayGrade('X99'), null);
    assert.equal(parsePayGrade(null), null);
});

test('retired Army officer with combat', () => {
    const p = profileOf('army_officer');
    assert.equal(p.branch, 'army');
    assert.equal(p.pay_grade, 'O-5');
    assert.equal(p.rank_group, 'officer');
    assert.equal(p.rank_abbrev, 'LTC');
    assert.equal(p.rank_title, 'Lieutenant Colonel');
    assert.equal(p.combat, true);
    assert.equal(p.retired, true);
    assert.equal(p.honorable, true);
    assert.equal(p.currently_serving, false);
    assert.deepEqual(p.components, ['active']);
    assert.deepEqual(p.eras, ['gulf_war', 'post_911']);
    assert.deepEqual(p.deployments.map(d => d.location), ['IRQ', 'AFG']);
    assert.equal(p.title38_status, 'confirmed');
});

test('Marine NCO uses Marine rank titles and is not retired', () => {
    const p = profileOf('marine_nco');
    assert.equal(p.branch, 'marine_corps');
    assert.equal(p.rank_group, 'nco');
    assert.equal(p.rank_abbrev, 'SSgt');
    assert.equal(p.retired, false);
    assert.equal(p.combat, true);
});

test('Navy officer still in the Reserve: highest grade, both components, still serving', () => {
    const p = profileOf('navy_reserve_officer');
    assert.equal(p.pay_grade, 'O-4');
    assert.equal(p.rank_abbrev, 'LCDR');
    assert.equal(p.component, 'reserve');
    assert.deepEqual(p.components.sort(), ['active', 'reserve']);
    assert.equal(p.currently_serving, true);
    assert.equal(p.service_end, null);
    // Character of service comes from the last completed period (honorable)
    assert.equal(p.honorable, true);
});

test('Army National Guard warrant officer', () => {
    const p = profileOf('guard_warrant');
    assert.equal(p.branch, 'army');
    assert.equal(p.component, 'guard');
    assert.equal(p.rank_group, 'warrant');
    assert.equal(p.rank_abbrev, 'CW3');
    assert.equal(p.retired, true);
});

test('general discharge is not honorable and stays out of the public profile', () => {
    const p = profileOf('af_general_discharge');
    assert.equal(p.branch, 'air_force');
    assert.equal(p.rank_abbrev, 'SrA');
    assert.equal(p.rank_group, 'junior_enlisted');
    assert.equal(p.honorable, false);
    assert.equal(p.discharge_category, 'general');
    const pub = publicProfile(p);
    assert.equal('discharge_category' in pub, false);
    assert.equal('honorable' in pub, false);
    assert.equal('title38_status' in pub, false);
});

test('no service record means no profile (waitlist)', () => {
    assert.equal(profileOf('no_record'), null);
    assert.equal(buildServiceProfile(null, null, TODAY), null);
});

test('Coast Guard is a branch, not the Guard component', () => {
    const p = buildServiceProfile({
        data: [{ attributes: { branch_of_service: 'Coast Guard', component_of_service: 'Active', start_date: '2010-01-01', end_date: '2014-01-01', pay_grade: 'E05', discharge_status: 'honorable' } }],
    }, null, TODAY);
    assert.equal(p.branch, 'coast_guard');
    assert.equal(p.component, 'active');
    assert.equal(p.rank_abbrev, 'PO2');
});

test('prior-enlisted officer is ranked by the officer grade', () => {
    const p = buildServiceProfile({
        data: [
            { attributes: { branch_of_service: 'Army', start_date: '2000-01-01', end_date: '2004-01-01', pay_grade: 'E06', discharge_status: 'honorable' } },
            { attributes: { branch_of_service: 'Army', start_date: '2004-05-01', end_date: '2012-01-01', pay_grade: 'O02', discharge_status: 'honorable' } },
        ],
    }, null, TODAY);
    assert.equal(p.rank_group, 'officer');
    assert.equal(p.rank_abbrev, '1LT');
});

test('audience rules', () => {
    const officer = profileOf('army_officer');
    const marine = profileOf('marine_nco');
    const navyReserve = profileOf('navy_reserve_officer');
    const airman = profileOf('af_general_discharge');

    const officersOnly = normalizeAudience({ rank_groups: ['officer', 'warrant'] });
    assert.equal(matchesAudience(officer, officersOnly), true);
    assert.equal(matchesAudience(marine, officersOnly), false);

    const armyCombat = normalizeAudience({ branches: ['army'], combat: true });
    assert.equal(matchesAudience(officer, armyCombat), true);
    assert.equal(matchesAudience(marine, armyCombat), false);

    const guardReserve = normalizeAudience({ components: ['reserve', 'guard'] });
    assert.equal(matchesAudience(navyReserve, guardReserve), true);
    assert.equal(matchesAudience(officer, guardReserve), false);

    const honorable = normalizeAudience({ honorable: true });
    assert.equal(matchesAudience(airman, honorable), false);
    assert.equal(matchesAudience(marine, honorable), true);

    // Everyone matches an open rule; nobody without a profile matches a gated one
    assert.equal(matchesAudience(airman, null), true);
    assert.equal(matchesAudience(null, officersOnly), false);

    assert.equal(describeAudience(armyCombat), 'ARMY · COMBAT');
    assert.equal(describeAudience(null), 'ALL MEMBERS');
});

test('audience validation rejects unknown values', () => {
    assert.throws(() => normalizeAudience({ branches: ['space_marines'] }));
    assert.throws(() => normalizeAudience({ clearance: 'TS' }));
    assert.throws(() => normalizeAudience({ combat: 'yes' }));
    assert.equal(normalizeAudience({}), null);
    assert.equal(normalizeAudience({ combat: false, branches: [] }), null);
    assert.deepEqual(normalizeAudience('{"retired":true}'), { retired: true });
});
