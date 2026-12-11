/**
 * Fake VA responses for local development (VA_MODE=mock). Shapes follow the
 * Veteran Service History and Eligibility API v2 spec. Never used in production.
 */

const ep = (a) => ({ id: `mock-${Math.random().toString(36).slice(2, 8)}`, type: 'service-history-episodes', attributes: a });
const confirmed = { data: { id: 'mock', type: 'veteran_status_confirmations', attributes: { veteran_status: 'confirmed' } } };
const summary = (s) => ({
    first_name: s.first, last_name: s.last,
    active_duty_status: s.active ? 'true' : 'false',
    combat_service_indicator: !!s.combat,
    duty_status_code: s.active ? 'A' : 'S',
    duty_status_text: s.active ? 'Active Component' : 'Separated',
    total_number_of_regular_active_duty_days: s.days || 0,
    total_number_of_reserve_active_duty_days: 0,
    total_number_of_guard_active_duty_days: 0,
    total_number_of_training_days: 0,
});

const PERSONAS = {
    army_officer: {
        label: 'Army LTC, retired, Iraq + Afghanistan (combat)',
        history: {
            data: [ep({
                first_name: 'Dana', last_name: 'Reyes', branch_of_service: 'Army', component_of_service: 'Active',
                service_type: 'Active Duty', start_date: '1996-06-01', end_date: '2018-06-30', pay_grade: 'O05',
                discharge_status: 'honorable', separation_reason: 'SUFFICIENT SERVICE FOR RETIREMENT',
                service_episode_combat_pay: true,
                deployments: [
                    { start_date: '2004-02-01', end_date: '2005-02-01', location: 'IRQ' },
                    { start_date: '2009-05-01', end_date: '2010-05-01', location: 'AFG' },
                ],
            })],
            military_summary: summary({ first: 'Dana', last: 'Reyes', combat: true, days: 8065 }),
        },
        status: confirmed,
    },
    marine_nco: {
        label: 'Marine SSgt, Iraq + Afghanistan (combat), honorable',
        history: {
            data: [ep({
                first_name: 'Chris', last_name: 'Okafor', branch_of_service: 'Marines', component_of_service: 'Active',
                service_type: 'Active Duty', start_date: '2005-07-11', end_date: '2013-07-10', pay_grade: 'E06',
                discharge_status: 'honorable', separation_reason: 'COMPLETION OF REQUIRED ACTIVE SERVICE',
                service_episode_combat_pay: true,
                deployments: [
                    { start_date: '2006-09-01', end_date: '2007-04-01', location: 'IRQ' },
                    { start_date: '2010-03-01', end_date: '2010-10-01', location: 'AFG' },
                ],
            })],
            military_summary: summary({ first: 'Chris', last: 'Okafor', combat: true, days: 2921 }),
        },
        status: confirmed,
    },
    navy_reserve_officer: {
        label: 'Navy LCDR, active then Reserve (still serving)',
        history: {
            data: [
                ep({
                    first_name: 'Sam', last_name: 'Lindqvist', branch_of_service: 'Navy', component_of_service: 'Active',
                    service_type: 'Active Duty', start_date: '2008-05-23', end_date: '2014-05-22', pay_grade: 'O03',
                    discharge_status: 'honorable', separation_reason: 'COMPLETION OF REQUIRED ACTIVE SERVICE',
                    service_episode_combat_pay: false, deployments: [{ start_date: '2011-01-10', end_date: '2011-07-10', location: 'BHR' }],
                }),
                ep({
                    first_name: 'Sam', last_name: 'Lindqvist', branch_of_service: 'Navy', component_of_service: 'Reserves',
                    service_type: 'Reserve', start_date: '2014-05-23', end_date: null, pay_grade: 'O04',
                    discharge_status: null, separation_reason: null, service_episode_combat_pay: false, deployments: [],
                }),
            ],
            military_summary: summary({ first: 'Sam', last: 'Lindqvist', active: false, days: 2191 }),
        },
        status: confirmed,
    },
    guard_warrant: {
        label: 'Army National Guard CW3, retired, Kuwait/Iraq (combat)',
        history: {
            data: [ep({
                first_name: 'Pat', last_name: 'Brennan', branch_of_service: 'Army National Guard', component_of_service: 'National Guard',
                service_type: 'National Guard', start_date: '1999-03-01', end_date: '2021-02-28', pay_grade: 'W03',
                discharge_status: 'honorable', separation_reason: 'RETIREMENT', service_episode_combat_pay: true,
                deployments: [{ start_date: '2003-01-15', end_date: '2004-04-15', location: 'KWT' }, { start_date: '2004-04-16', end_date: '2004-12-15', location: 'IRQ' }],
            })],
            military_summary: summary({ first: 'Pat', last: 'Brennan', combat: true, days: 700 }),
        },
        status: confirmed,
    },
    af_general_discharge: {
        label: 'Air Force SrA, general discharge, no deployments',
        history: {
            data: [ep({
                first_name: 'Jordan', last_name: 'Kim', branch_of_service: 'Air Force', component_of_service: 'Active',
                service_type: 'Active Duty', start_date: '2015-01-06', end_date: '2018-11-30', pay_grade: 'E04',
                discharge_status: 'general', separation_reason: 'MISCONDUCT (MINOR INFRACTIONS)',
                service_episode_combat_pay: false, deployments: [],
            })],
            military_summary: summary({ first: 'Jordan', last: 'Kim', days: 1424 }),
        },
        status: confirmed,
    },
    no_record: {
        label: 'No service record found (goes to waitlist)',
        history: { data: [], military_summary: null },
        status: { data: { id: 'mock', type: 'veteran_status_confirmations', attributes: { veteran_status: 'not confirmed', not_confirmed_reason: 'PERSON_NOT_FOUND' } } },
    },
    va_error: {
        label: 'VA system error',
        error: true,
    },
};

module.exports = { PERSONAS };
