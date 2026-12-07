import { createScheduleApi, createFixtureScheduleApi } from './schedules.js';
import { mountScheduleWorkspace } from './schedule-workspace.js';

// Office's schedule screen: the organization's mission schedules, on
// Command's schedule API. The view itself (schedule-workspace.js and
// schedules.js) is the one the Command console uses; a firing's run opens on
// the floor, at its address (`./#/run/<id>`).

const $ = (id) => document.getElementById(id);
const config = globalThis.AGENTUX_OFFICE_CONFIG || {};
const organizationId = config.organizationId || 'org-demo';
const runHref = (runId) => `./#/run/${encodeURIComponent(runId)}`;

/** Demo: two schedules and their firings, the second paused. */
function demoApi() {
  const at = (day, hour) => `2026-12-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00Z`;
  const input = { missionId: 'ship', repository: 'acme/robot-firmware', prompt: 'Cut the weekly release candidate' };
  const base = { organizationId, createdBy: 'oidc:maya', createdAt: at(1, 9), updatedAt: at(1, 9), revision: 1, runAt: null };
  return createFixtureScheduleApi({
    organizationId,
    subject: 'oidc:maya',
    schedules: [
      { ...base, scheduleId: 'schedule-weekly', name: 'Weekly release candidate', input, cron: '0 9 * * 1', timezone: 'America/Sao_Paulo', missedPolicy: 'run_once', concurrencyPolicy: 'skip', status: 'active', nextRunAt: at(14, 12), lastRunAt: at(7, 12), lastRunId: 'run-fulfillment' },
      { ...base, scheduleId: 'schedule-audit', name: 'Dependency audit', input: { ...input, missionId: 'audit', prompt: 'Audit dependencies for advisories' }, cron: '0 6 * * *', timezone: 'Europe/Berlin', missedPolicy: 'skip', concurrencyPolicy: 'queue', status: 'paused', nextRunAt: null, lastRunAt: null, lastRunId: null }
    ],
    occurrences: {
      'schedule-weekly': [
        { scheduleId: 'schedule-weekly', scheduledFor: at(7, 12), runId: 'run-fulfillment', status: 'dispatched', error: '', run: { runId: 'run-fulfillment', status: 'running' } },
        { scheduleId: 'schedule-weekly', scheduledFor: at(1, 12), runId: 'scheduled-demo-1', status: 'skipped', error: 'previous run still active', run: null }
      ]
    }
  });
}

const live = Boolean(config.command);
const api = live ? createScheduleApi() : demoApi();
let grants = live ? {} : { [organizationId]: ['organization.read', 'node.command'] };
let missionIds = live ? [] : ['ship', 'audit'];

$('organization-name').textContent = organizationId;
$('mode').textContent = live ? 'AgentUX Command' : 'demo data';

const workspace = mountScheduleWorkspace({
  api,
  config: { organizationId },
  getGrants: () => grants,
  getMissionIds: () => missionIds,
  runHref
});

async function json(path) {
  const response = await fetch(path, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
  return { status: response.status, body: response.ok ? await response.json().catch(() => null) : null };
}

async function start() {
  if (live) {
    const me = await json('/v1/auth/me').catch(() => ({ status: 0, body: null }));
    if (me.status === 401) {
      $('sign-in').hidden = !config.signIn;
      $('sign-in').href = `/v1/auth/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`;
      $('schedule-state').textContent = config.signIn ? 'Sign in to Command to see this organization\'s schedules.' : 'Operator sign-in is not configured on this Command server.';
      $('schedule-state').className = 'mission-state state-error';
      $('schedule-new').disabled = true;
      return;
    }
    grants = Object.fromEntries(Object.entries(me.body?.organizations || {}).map(([org, held]) => [org, Array.isArray(held) ? held : []]));
    // The missions to offer in the form: those of the published definition.
    const projection = await json(`/v1/office/projection?organizationId=${encodeURIComponent(organizationId)}`).catch(() => ({ body: null }));
    missionIds = (projection.body?.missions || []).map((mission) => mission.id).filter(Boolean);
    if (projection.body?.organization?.name) $('organization-name').textContent = projection.body.organization.name;
  }
  workspace.updateAccess();
  await workspace.refresh();
}

void start();
