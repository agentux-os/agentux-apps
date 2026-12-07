import assert from 'node:assert/strict';
import {
  createScheduleApi, canReadSchedules, canManageSchedules, formatIn, describeWhen, scheduleZone, scheduleBody, formValues,
  firingLabel, renderScheduleCard, renderScheduleDetail, performScheduleAction, scheduleErrorMessage, timeZones, actionBlock
} from './schedules.js';

const schedule = (extra = {}) => ({
  scheduleId: 'schedule-1', organizationId: 'acme', name: 'Nightly triage', status: 'active', revision: 3,
  input: { missionId: 'triage', repository: 'acme/app', prompt: 'Triage new issues' },
  cron: '0 9 * * 1-5', timezone: 'America/Sao_Paulo', runAt: null,
  missedPolicy: 'run_once', concurrencyPolicy: 'queue',
  nextRunAt: '2026-12-08T12:00:00Z', lastRunAt: '2026-12-07T12:00:00Z', lastRunId: 'scheduled-abc',
  createdBy: 'ana@acme', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', ...extra
});

// The API: paths, methods and bodies Command's schedule routes take.
{
  const calls = [];
  const fetchImpl = async (path, options) => {
    calls.push({ path, method: options.method || 'GET', body: options.body && JSON.parse(options.body), credentials: options.credentials });
    return new Response(JSON.stringify(path.endsWith('/schedules') && !options.method ? { organizationId: 'acme', schedules: [schedule()] } : schedule()), { status: 200 });
  };
  const api = createScheduleApi({ fetchImpl });
  assert.equal((await api.list('acme corp')).length, 1);
  await api.get('acme', 'schedule/1');
  await api.create('acme', { name: 'x' });
  await api.update('acme', 'schedule-1', 3, { name: 'y' });
  await api.pause('acme', 'schedule-1');
  await api.resume('acme', 'schedule-1');
  await api.remove('acme', 'schedule-1');
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
    'GET /v1/organizations/acme%20corp/schedules',
    'GET /v1/organizations/acme/schedules/schedule%2F1',
    'POST /v1/organizations/acme/schedules',
    'PATCH /v1/organizations/acme/schedules/schedule-1',
    'POST /v1/organizations/acme/schedules/schedule-1/pause',
    'POST /v1/organizations/acme/schedules/schedule-1/resume',
    'DELETE /v1/organizations/acme/schedules/schedule-1'
  ]);
  assert.deepEqual(calls[3].body, { expectedRevision: 3, schedule: { name: 'y' } });
  assert.ok(calls.every((c) => c.credentials === 'same-origin'));
  // createScheduleApi() with no options builds (the 0.1.1 console bug, again).
  assert.equal(typeof createScheduleApi().list, 'function');
}

// A refused call carries the status, so the view can say what it means.
{
  const api = createScheduleApi({ fetchImpl: async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }) });
  await assert.rejects(api.pause('acme', 'schedule-1'), (error) => error.status === 403 && error.message === 'forbidden');
}

// Authorization: read takes organization.read, changes take node.command.
{
  const grants = { acme: ['organization.read'], beta: ['organization.read', 'node.command'], '*': [] };
  assert.equal(canReadSchedules(grants, 'acme'), true);
  assert.equal(canManageSchedules(grants, 'acme'), false);
  assert.equal(canManageSchedules(grants, 'beta'), true);
  assert.equal(canReadSchedules(grants, 'gamma'), false);
  assert.match(actionBlock({ canManage: false, offline: false, status: 'active' }), /node\.command/);
  assert.match(actionBlock({ canManage: true, offline: true, status: 'active' }), /offline/);
  assert.equal(actionBlock({ canManage: true, offline: false, status: 'active' }), '');

  // A reader sees the schedule but every action is disabled, and says why.
  const html = renderScheduleDetail({ schedule: schedule(), occurrences: [] }, { canManage: false });
  for (const action of ['edit', 'pause', 'delete']) assert.match(html, new RegExp(`data-schedule-action="${action}" disabled`));
  assert.match(html, /takes node\.command/);
  const manager = renderScheduleDetail({ schedule: schedule(), occurrences: [] }, { canManage: true });
  assert.doesNotMatch(manager, /data-schedule-action="pause" disabled/);

  // Command refusing an action (403) is reported as such, and not as done.
  const refused = await performScheduleAction({ pause: async () => { throw Object.assign(new Error('forbidden'), { status: 403 }); } }, 'acme', schedule(), 'pause');
  assert.equal(refused.ok, false);
  assert.match(refused.message, /do not have permission to pause schedules.*node\.command/);
  assert.match(scheduleErrorMessage({ status: 401 }), /Sign in again/);
  assert.match(scheduleErrorMessage({ status: 409 }), /changed this schedule meanwhile/);
  assert.match(scheduleErrorMessage({ status: 422, message: 'invalid cron schedule: x' }), /did not accept.*invalid cron/);
  assert.match(scheduleErrorMessage({ status: 503 }), /Nothing was changed/);
}

// Time zones: recurrence is shown in the schedule's own zone, and named.
{
  assert.equal(formatIn('2026-12-08T12:00:00Z', 'America/Sao_Paulo'), 'Tue, 8 Dec 2026, 09:00 (America/Sao_Paulo)');
  assert.equal(formatIn('2026-12-08T12:00:00Z', 'Asia/Tokyo'), 'Tue, 8 Dec 2026, 21:00 (Asia/Tokyo)');
  assert.equal(formatIn('2026-12-08T12:00:00Z', 'Not/AZone'), '2026-12-08 12:00 (UTC)');
  assert.equal(scheduleZone(schedule()), 'America/Sao_Paulo');
  assert.equal(scheduleZone(schedule({ cron: null, timezone: null, runAt: '2026-12-24T15:00:00Z' })), 'UTC');
  assert.equal(describeWhen(schedule()), 'Recurring: weekdays at 09:00 · 0 9 * * 1-5 in America/Sao_Paulo');
  assert.equal(describeWhen(schedule({ cron: null, timezone: null, runAt: '2026-12-24T15:00:00Z' })), 'Once: Thu, 24 Dec 2026, 15:00 (UTC)');

  const html = renderScheduleDetail({ schedule: schedule(), occurrences: [] }, { canManage: true });
  assert.match(html, /Recurrence is calculated in America\/Sao_Paulo/);
  assert.match(html, /Next firing<\/dt><dd>Tue, 8 Dec 2026, 09:00 \(America\/Sao_Paulo\)/);
  assert.match(html, /Last firing<\/dt><dd>Mon, 7 Dec 2026, 09:00 \(America\/Sao_Paulo\)/);
  assert.match(renderScheduleCard(schedule()), /Next: Tue, 8 Dec 2026, 09:00 \(America\/Sao_Paulo\)/);
  assert.match(renderScheduleCard(schedule({ status: 'paused' })), /Paused: no firing until resumed/);

  const zones = timeZones({ supportedValuesOf: () => ['Asia/Tokyo', 'UTC'], DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: 'America/Sao_Paulo' }) }) });
  assert.deepEqual(zones, ['America/Sao_Paulo', 'UTC', 'Asia/Tokyo']);
}

// Pause and resume: the right call, and a message from Command's answer.
{
  const calls = [];
  const api = {
    pause: async (org, id) => { calls.push(`pause ${org} ${id}`); return schedule({ status: 'paused' }); },
    resume: async (org, id) => { calls.push(`resume ${org} ${id}`); return schedule({ nextRunAt: '2026-12-09T12:00:00Z' }); },
    remove: async (org, id) => { calls.push(`remove ${org} ${id}`); return { deleted: true }; }
  };
  const paused = await performScheduleAction(api, 'acme', schedule(), 'pause');
  assert.deepEqual(paused, { ok: true, kind: 'info', message: 'Paused “Nightly triage”. It will not fire until resumed.' });
  const resumed = await performScheduleAction(api, 'acme', schedule({ status: 'paused' }), 'resume');
  assert.equal(resumed.message, 'Resumed “Nightly triage”. Next firing: Wed, 9 Dec 2026, 09:00 (America/Sao_Paulo).');
  const removed = await performScheduleAction(api, 'acme', schedule(), 'delete');
  assert.match(removed.message, /Deleted .* past runs are kept/);
  assert.deepEqual(calls, ['pause acme schedule-1', 'resume acme schedule-1', 'remove acme schedule-1']);

  // Command saying 409 (already paused elsewhere) is not reported as paused.
  const conflict = await performScheduleAction({ resume: async () => { throw Object.assign(new Error('schedule cannot perform that action'), { status: 409 }); } }, 'acme', schedule({ status: 'paused' }), 'resume');
  assert.equal(conflict.ok, false);

  // A paused schedule offers Resume, an active one Pause; a completed one-time schedule neither.
  assert.match(renderScheduleDetail({ schedule: schedule({ status: 'paused' }) }, { canManage: true }), /data-schedule-action="resume">Resume/);
  assert.match(renderScheduleDetail({ schedule: schedule() }, { canManage: true }), /data-schedule-action="pause">Pause/);
  assert.match(renderScheduleDetail({ schedule: schedule({ status: 'completed' }) }, { canManage: true }), /data-schedule-action="pause" disabled/);
}

// Firings link to their runs; skipped and failed firings say so.
{
  const occurrences = [
    { scheduleId: 'schedule-1', scheduledFor: '2026-12-07T12:00:00Z', runId: 'scheduled-abc', status: 'dispatched', error: '', run: { runId: 'scheduled-abc', status: 'waiting_approval' } },
    { scheduleId: 'schedule-1', scheduledFor: '2026-12-04T12:00:00Z', runId: 'scheduled-def', status: 'skipped', error: 'previous run still active', run: null },
    { scheduleId: 'schedule-1', scheduledFor: '2026-12-03T12:00:00Z', runId: 'scheduled-ghi', status: 'failed', error: 'no published definition', run: null }
  ];
  const html = renderScheduleDetail({ schedule: schedule(), occurrences }, { canManage: true });
  assert.match(html, /<button type="button" class="link-button" data-open-run="scheduled-abc">scheduled-abc<\/button> \(waiting approval\)/);
  assert.match(html, /data-open-run="scheduled-abc">Open its run/, 'the last firing links to its run too');
  assert.doesNotMatch(html, /data-open-run="scheduled-def"/, 'a skipped firing started no run');
  assert.match(html, /chip-blocked">Skipped<\/span><span class="firing-error">previous run still active/);
  assert.match(html, /chip-failed">Failed to start<\/span><span class="firing-error">no published definition/);
  assert.match(html, /Mon, 7 Dec 2026, 09:00 \(America\/Sao_Paulo\)/);
  assert.match(html, /still goes through the node's policy and any human approval gates/);
  assert.deepEqual(firingLabel('dispatching'), { label: 'Starting', tone: 'running' });
  assert.match(renderScheduleDetail({ schedule: schedule(), occurrences: [] }), /No firings yet/);
}

// Names and errors from Command are escaped.
{
  const html = renderScheduleDetail({ schedule: schedule({ name: '<img src=x onerror=alert(1)>' }), occurrences: [{ scheduledFor: '2026-12-07T12:00:00Z', runId: '"><script>', status: 'failed', error: '<b>x</b>' }] });
  assert.doesNotMatch(html, /<img|<script|<b>/);
  assert.doesNotMatch(renderScheduleCard(schedule({ name: '<i>x</i>' })), /<i>/);
}

// The form: Command's body, or the errors to fix first.
{
  const form = { name: ' Nightly triage ', missionId: 'triage', repository: 'acme/app', prompt: 'Triage', kind: 'recurring', cron: '0  9 * * 1-5', timezone: 'America/Sao_Paulo', missedPolicy: 'run_once', concurrencyPolicy: 'queue', title: '', nodeId: 'node-a' };
  assert.deepEqual(scheduleBody(form).body, {
    name: 'Nightly triage', input: { missionId: 'triage', repository: 'acme/app', prompt: 'Triage', nodeId: 'node-a' },
    missedPolicy: 'run_once', concurrencyPolicy: 'queue', cron: '0 9 * * 1-5', timezone: 'America/Sao_Paulo'
  });
  const once = scheduleBody({ ...form, kind: 'once', runAt: '2026-12-24T12:00' }).body;
  assert.equal(once.cron, undefined);
  assert.equal(once.runAt, new Date('2026-12-24T12:00').toISOString(), 'read in the browser zone, sent as UTC');
  const { errors } = scheduleBody({ kind: 'recurring', cron: '0 9 * *', missedPolicy: 'never' });
  assert.deepEqual(Object.keys(errors).sort(), ['cron', 'missedPolicy', 'missionId', 'name', 'prompt', 'repository']);
  assert.ok(scheduleBody({ ...form, kind: 'once', runAt: '' }).errors.runAt);
  assert.ok(scheduleBody({ ...form, name: 'x'.repeat(201) }).errors.name);
  const values = formValues(schedule());
  assert.equal(values.kind, 'recurring');
  assert.equal(values.timezone, 'America/Sao_Paulo');
  assert.deepEqual(scheduleBody({ ...values }).body.input, schedule().input, 'an unchanged form saves the same schedule');
}

console.log('schedules: ok');

// A page that opens runs by address links them instead.
{
  const occurrences = [{ scheduledFor: '2026-12-07T12:00:00Z', runId: 'scheduled-abc', status: 'dispatched', run: { status: 'completed' } }];
  const html = renderScheduleDetail({ schedule: schedule(), occurrences }, { runHref: (id) => `./#/run/${encodeURIComponent(id)}` });
  assert.match(html, /<a class="link-button" href=".\/#\/run\/scheduled-abc">scheduled-abc<\/a> \(completed\)/);
  assert.doesNotMatch(html, /data-open-run/);
}

// The demo API keeps Command's rules.
{
  const { createFixtureScheduleApi } = await import('./schedules.js');
  const api = createFixtureScheduleApi({ organizationId: 'acme', schedules: [schedule()] });
  await api.pause('acme', 'schedule-1');
  await assert.rejects(api.pause('acme', 'schedule-1'), (error) => error.status === 409);
  await assert.rejects(api.update('acme', 'schedule-1', 3, {}), (error) => error.status === 409, 'a stale revision is refused');
  assert.equal((await api.resume('acme', 'schedule-1')).status, 'active');
  const made = await api.create('acme', { name: 'Once', input: schedule().input, runAt: '2026-12-24T12:00:00Z', missedPolicy: 'skip', concurrencyPolicy: 'skip' });
  assert.equal((await api.list('acme')).length, 2);
  await api.remove('acme', made.scheduleId);
  await assert.rejects(api.get('acme', made.scheduleId), (error) => error.status === 404);
  assert.equal((await api.list('acme')).length, 1);
}
console.log('schedules (links, demo): ok');
