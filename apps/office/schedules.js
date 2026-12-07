// Organization mission schedules, as Command serves them
// (/v1/organizations/<org>/schedules): the API, and the pure helpers the
// Schedules workspace uses to describe, validate and label them.

async function readJSON(response) {
  try { return await response.json(); } catch { return null; }
}

export function createScheduleApi({ fetchImpl = fetch } = {}) {
  const request = async (path, options = {}) => {
    const response = await fetchImpl(path, {
      credentials: 'same-origin',
      ...options,
      headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}) }
    });
    const body = await readJSON(response);
    if (!response.ok) {
      const error = new Error(body?.error?.message || body?.error || `Command answered ${response.status}`);
      error.status = response.status;
      error.body = body;
      throw error;
    }
    return body;
  };
  const base = (org) => `/v1/organizations/${encodeURIComponent(org)}/schedules`;
  const one = (org, id) => `${base(org)}/${encodeURIComponent(id)}`;
  return {
    list: async (org) => (await request(base(org))).schedules ?? [],
    get: (org, id) => request(one(org, id)),
    create: (org, schedule) => request(base(org), { method: 'POST', body: JSON.stringify(schedule) }),
    update: (org, id, expectedRevision, schedule) => request(one(org, id), { method: 'PATCH', body: JSON.stringify({ expectedRevision, schedule }) }),
    pause: (org, id) => request(`${one(org, id)}/pause`, { method: 'POST' }),
    resume: (org, id) => request(`${one(org, id)}/resume`, { method: 'POST' }),
    remove: (org, id) => request(one(org, id), { method: 'DELETE' })
  };
}

/**
 * The same API over memory, for a page's demo mode: Command's rules for
 * revisions, pause and resume, and soft delete. It cannot evaluate cron, so a
 * schedule created here has no next firing.
 */
export function createFixtureScheduleApi({ organizationId = 'org-demo', subject = 'demo', schedules = [], occurrences = {} } = {}) {
  const store = new Map(schedules.map((schedule) => [schedule.scheduleId, structuredClone(schedule)]));
  let count = store.size;
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const find = (id) => { const found = store.get(id); if (!found || found.status === 'deleted') throw fail(404, 'schedule not found'); return found; };
  const copy = (value) => structuredClone(value);
  const touch = (schedule) => { schedule.revision += 1; schedule.updatedAt = new Date().toISOString(); return copy(schedule); };
  return {
    mode: 'fixture',
    list: async () => [...store.values()].filter((schedule) => schedule.status !== 'deleted').map(copy),
    get: async (org, id) => ({ schedule: copy(find(id)), occurrences: copy(occurrences[id] || []) }),
    create: async (org, body) => {
      count += 1;
      const now = new Date().toISOString();
      const schedule = { scheduleId: `schedule-demo-${count}`, organizationId, ...body, cron: body.cron ?? null, timezone: body.timezone ?? null, runAt: body.runAt ?? null, status: 'active', nextRunAt: body.runAt ?? null, lastRunAt: null, lastRunId: null, createdBy: subject, createdAt: now, updatedAt: now, revision: 1 };
      store.set(schedule.scheduleId, schedule);
      return copy(schedule);
    },
    update: async (org, id, expectedRevision, body) => {
      const schedule = find(id);
      if (schedule.revision !== expectedRevision) throw fail(409, 'schedule changed meanwhile; retry');
      Object.assign(schedule, { cron: null, timezone: null, runAt: null }, body, { nextRunAt: body.runAt ?? schedule.nextRunAt });
      return touch(schedule);
    },
    pause: async (org, id) => { const schedule = find(id); if (schedule.status !== 'active') throw fail(409, 'schedule cannot perform that action'); schedule.status = 'paused'; return touch(schedule); },
    resume: async (org, id) => { const schedule = find(id); if (schedule.status !== 'paused') throw fail(409, 'schedule cannot perform that action'); schedule.status = 'active'; return touch(schedule); },
    remove: async (org, id) => { const schedule = find(id); schedule.status = 'deleted'; schedule.nextRunAt = null; touch(schedule); return { deleted: true, scheduleId: id }; }
  };
}

const grantsIn = (grants, org) => grants?.[org] || grants?.['*'] || [];
export const canReadSchedules = (grants, org) => grantsIn(grants, org).includes('organization.read');
/** Creating, editing, pausing, resuming and deleting take node.command, like starting a run. */
export const canManageSchedules = (grants, org) => grantsIn(grants, org).includes('node.command');

export const MISSED_POLICIES = [
  { value: 'skip', label: 'Skip', help: 'If Command was down when a firing was due, that firing is recorded as skipped.' },
  { value: 'run_once', label: 'Run once', help: 'If firings were missed, start one run for them when Command is back.' },
  { value: 'run_all', label: 'Run all', help: 'Start a run for every missed firing (up to 100 at a time).' }
];
export const CONCURRENCY_POLICIES = [
  { value: 'skip', label: 'Skip', help: 'If the previous run is still going, skip this firing.' },
  { value: 'queue', label: 'Queue', help: 'If the previous run is still going, start this one when it ends.' },
  { value: 'allow', label: 'Allow', help: 'Start this firing even if the previous run is still going.' }
];
const MISSED = Object.fromEntries(MISSED_POLICIES.map((p) => [p.value, p.label]));
const CONCURRENCY = Object.fromEntries(CONCURRENCY_POLICIES.map((p) => [p.value, p.label]));
export const missedLabel = (value) => MISSED[value] || String(value || 'not set');
export const concurrencyLabel = (value) => CONCURRENCY[value] || String(value || 'not set');

/** Ready-made five-field cron expressions for the form. */
export const CRON_PRESETS = [
  { label: 'Every hour', cron: '0 * * * *' },
  { label: 'Every day at 09:00', cron: '0 9 * * *' },
  { label: 'Weekdays at 09:00', cron: '0 9 * * 1-5' },
  { label: 'Mondays at 09:00', cron: '0 9 * * 1' },
  { label: 'First day of the month at 09:00', cron: '0 9 1 * *' }
];

const STATUS = { active: 'Active', paused: 'Paused', completed: 'Completed', deleted: 'Deleted' };
export const scheduleStatusLabel = (status) => STATUS[status] || String(status || 'unknown');

const FIRING = {
  pending: ['Due', 'pending'],
  dispatching: ['Starting', 'running'],
  dispatched: ['Run started', 'completed'],
  skipped: ['Skipped', 'blocked'],
  failed: ['Failed to start', 'failed']
};
/** A firing's outcome as words and a tone. */
export function firingLabel(status) {
  const [label, tone] = FIRING[status] || [String(status || 'unknown'), 'pending'];
  return { label, tone };
}

/** A time in one IANA zone, e.g. "Mon, 8 Dec 2026, 09:00 (America/Sao_Paulo)"; the zone is always named. */
export function formatIn(iso, timeZone) {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return String(iso);
  const zone = timeZone || 'UTC';
  try {
    return `${at.toLocaleString('en-GB', { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })} (${zone})`;
  } catch {
    return `${at.toISOString().replace('T', ' ').slice(0, 16)} (UTC)`;
  }
}

/** The zone a schedule's times are read in: its own for cron, UTC for a one-time run. */
export const scheduleZone = (schedule) => (schedule?.cron ? schedule.timezone || 'UTC' : 'UTC');

/** "Recurring: 0 9 * * 1-5 in America/Sao_Paulo" or "Once: …". */
export function describeWhen(schedule) {
  if (schedule?.cron) {
    const preset = CRON_PRESETS.find((p) => p.cron === schedule.cron.trim());
    return `Recurring: ${preset ? `${preset.label.toLowerCase()} · ` : ''}${schedule.cron} in ${schedule.timezone || 'UTC'}`;
  }
  if (schedule?.runAt) return `Once: ${formatIn(schedule.runAt, 'UTC')}`;
  return 'No time set';
}

/** The browser's IANA zones, the browser's own first; UTC is always offered. */
export function timeZones(intl = Intl) {
  let zones = [];
  try { zones = intl.supportedValuesOf('timeZone'); } catch { zones = []; }
  let local = 'UTC';
  try { local = intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { /* keep UTC */ }
  return [...new Set([local, 'UTC', ...zones])];
}

const CRON_FIELD = /^[\d*,\-/A-Za-z?]+$/;

/**
 * The form's values as Command's schedule body, or the errors to show.
 * Command validates again (and computes the next firing); this catches what
 * the operator can fix before sending. A one-time `runAt` is read in the
 * browser's own time zone (a `datetime-local` value) and sent as UTC.
 */
export function scheduleBody(form) {
  const errors = {};
  const text = (key) => String(form[key] ?? '').trim();
  const name = text('name');
  if (!name) errors.name = 'Give the schedule a name.';
  else if (name.length > 200) errors.name = 'Keep the name under 200 characters.';
  const missionId = text('missionId');
  if (!missionId) errors.missionId = 'Choose the mission to run.';
  const repository = text('repository');
  if (!repository) errors.repository = 'Say which repository the run works in.';
  const prompt = text('prompt');
  if (!prompt) errors.prompt = 'Say what the run should do.';
  const input = { missionId, repository, prompt, ...(text('title') ? { title: text('title') } : {}), ...(text('nodeId') ? { nodeId: text('nodeId') } : {}) };
  const body = { name, input, missedPolicy: text('missedPolicy') || 'skip', concurrencyPolicy: text('concurrencyPolicy') || 'skip' };
  if (!MISSED[body.missedPolicy]) errors.missedPolicy = 'Choose what happens to missed firings.';
  if (!CONCURRENCY[body.concurrencyPolicy]) errors.concurrencyPolicy = 'Choose what happens when a run is still going.';
  if (text('kind') === 'once') {
    const local = text('runAt');
    const at = local ? new Date(local) : null;
    if (!at || Number.isNaN(at.getTime())) errors.runAt = 'Choose the date and time to run.';
    else body.runAt = at.toISOString();
  } else {
    const cron = text('cron').replace(/\s+/g, ' ');
    const fields = cron ? cron.split(' ') : [];
    if (fields.length !== 5 || !fields.every((field) => CRON_FIELD.test(field))) errors.cron = 'Use five cron fields: minute hour day-of-month month day-of-week (for example 0 9 * * 1-5).';
    body.cron = cron;
    body.timezone = text('timezone') || 'UTC';
  }
  return Object.keys(errors).length ? { errors } : { body };
}

/** The form's values for an existing schedule (a one-time runAt shown in the browser's zone). */
export function formValues(schedule) {
  const local = (iso) => {
    if (!iso) return '';
    const at = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
  };
  return {
    name: schedule.name || '',
    missionId: schedule.input?.missionId || '',
    repository: schedule.input?.repository || '',
    prompt: schedule.input?.prompt || '',
    title: schedule.input?.title || '',
    nodeId: schedule.input?.nodeId || '',
    kind: schedule.cron ? 'recurring' : 'once',
    cron: schedule.cron || '',
    timezone: schedule.timezone || '',
    runAt: local(schedule.runAt),
    missedPolicy: schedule.missedPolicy || 'skip',
    concurrencyPolicy: schedule.concurrencyPolicy || 'skip'
  };
}

/** What a failed schedule call means for the operator. */
export function scheduleErrorMessage(error, action = 'change this schedule') {
  switch (error?.status) {
    case 401: return 'Your Command session ended. Sign in again.';
    case 403: return `You do not have permission to ${action} in this organization (it takes node.command).`;
    case 404: return 'This schedule no longer exists. The list has been reloaded.';
    case 409: return 'Someone changed this schedule meanwhile, or it cannot do that now. The list has been reloaded; check it and try again.';
    case 422: return `Command did not accept the schedule: ${error.message}`;
    case 503: return 'Command\'s schedule store is unavailable. Nothing was changed; try again shortly.';
    default: return `Command did not confirm the change: ${error?.message || 'no answer'}`;
  }
}

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

/** One schedule in the list: a button that selects it. */
export function renderScheduleCard(schedule, selected = false) {
  const zone = scheduleZone(schedule);
  const next = schedule.status === 'active' && schedule.nextRunAt ? `Next: ${formatIn(schedule.nextRunAt, zone)}` : schedule.status === 'paused' ? 'Paused: no firing until resumed' : 'No next firing';
  return `<button type="button" class="run-card schedule-card ${selected ? 'run-selected' : ''}" data-schedule-select="${esc(schedule.scheduleId)}" aria-pressed="${selected}">
    <span class="run-card-heading"><strong>${esc(schedule.name)}</strong><span class="run-status status-${esc(schedule.status)}">${esc(scheduleStatusLabel(schedule.status))}</span></span>
    <span class="run-card-meta">${esc(schedule.input?.missionId)} · ${esc(describeWhen(schedule))}</span>
    <span class="run-card-meta">${esc(next)}</span>
  </button>`;
}

/** Why an action is not offered, or '' when it is. */
export function actionBlock({ canManage, offline, status }) {
  if (offline) return 'You are offline: reconnect to change schedules.';
  if (!canManage) return 'Changing schedules takes node.command in this organization.';
  if (status === 'deleted') return 'This schedule was deleted.';
  return '';
}

/**
 * A schedule's detail: when it fires (in the zone its recurrence is
 * calculated in), its policies, its actions, and its firings, each linked
 * to the run it started.
 */
export function renderScheduleDetail({ schedule, occurrences = [] }, { canManage = false, offline = false, runHref = null } = {}) {
  const zone = scheduleZone(schedule);
  const blocked = actionBlock({ canManage, offline, status: schedule.status });
  const disabled = blocked ? ' disabled' : '';
  // A page that opens runs by address (Office: `./#/run/<id>`) links them;
  // the console opens them in its Mission workspace from a button.
  const runButton = (runId, text) => !runId ? ''
    : runHref ? `<a class="link-button" href="${esc(runHref(runId))}">${esc(text || runId)}</a>`
      : `<button type="button" class="link-button" data-open-run="${esc(runId)}">${esc(text || runId)}</button>`;
  const zoneNote = schedule.cron
    ? `Recurrence is calculated in ${esc(zone)}; times below are shown in that zone.`
    : 'A one-time schedule is stored in UTC; times below are shown in UTC.';
  const toggle = schedule.status === 'paused'
    ? `<button type="button" class="secondary-button" data-schedule-action="resume"${disabled}>Resume</button>`
    : `<button type="button" class="secondary-button" data-schedule-action="pause"${schedule.status === 'active' ? disabled : ' disabled'}>Pause</button>`;
  const firings = occurrences.length
    ? `<table class="firing-table"><caption class="visually-hidden">Firings of ${esc(schedule.name)}, newest first</caption>
        <thead><tr><th scope="col">Scheduled for</th><th scope="col">Outcome</th><th scope="col">Run</th></tr></thead>
        <tbody>${occurrences.map((occurrence) => {
          const { label, tone } = firingLabel(occurrence.status);
          const started = occurrence.status === 'dispatched' || occurrence.run;
          const runStatus = occurrence.run?.status ? ` (${String(occurrence.run.status).replace(/[_-]+/g, ' ')})` : '';
          return `<tr>
            <td>${esc(formatIn(occurrence.scheduledFor, zone))}</td>
            <td><span class="activity-chip chip-${esc(tone)}">${esc(label)}</span>${occurrence.error ? `<span class="firing-error">${esc(occurrence.error)}</span>` : ''}</td>
            <td>${started ? `${runButton(occurrence.runId)}${esc(runStatus)}` : '<span class="subtle">No run started</span>'}</td>
          </tr>`;
        }).join('')}</tbody></table>`
    : '<p class="subtle">No firings yet.</p>';
  return `<div class="schedule-detail-heading">
      <h3 id="schedule-detail-title">${esc(schedule.name)}</h3>
      <span class="run-status status-${esc(schedule.status)}">${esc(scheduleStatusLabel(schedule.status))}</span>
    </div>
    <dl class="schedule-facts">
      <div><dt>Mission</dt><dd>${esc(schedule.input?.missionId)}${schedule.input?.title ? ` · ${esc(schedule.input.title)}` : ''}</dd></div>
      <div><dt>Repository</dt><dd>${esc(schedule.input?.repository)}</dd></div>
      <div><dt>Node</dt><dd>${esc(schedule.input?.nodeId || 'Any connected node')}</dd></div>
      <div><dt>Owner</dt><dd>${esc(schedule.createdBy)}</dd></div>
      <div><dt>When</dt><dd>${esc(describeWhen(schedule))}</dd></div>
      <div><dt>Time zone</dt><dd>${esc(zone)} <small>${zoneNote}</small></dd></div>
      <div><dt>Next firing</dt><dd>${schedule.status === 'active' && schedule.nextRunAt ? esc(formatIn(schedule.nextRunAt, zone)) : schedule.status === 'paused' ? 'None while paused' : 'None'}</dd></div>
      <div><dt>Last firing</dt><dd>${schedule.lastRunAt ? `${esc(formatIn(schedule.lastRunAt, zone))} ${runButton(schedule.lastRunId, 'Open its run')}` : 'Never fired'}</dd></div>
      <div><dt>Missed firings</dt><dd>${esc(missedLabel(schedule.missedPolicy))}</dd></div>
      <div><dt>While a run is going</dt><dd>${esc(concurrencyLabel(schedule.concurrencyPolicy))}</dd></div>
    </dl>
    <p class="schedule-policy">A firing only starts a run. The run still goes through the node's policy and any human approval gates, as a run started by hand does.</p>
    <div class="schedule-actions">
      <button type="button" class="secondary-button" data-schedule-action="edit"${disabled}>Edit</button>
      ${toggle}
      <button type="button" class="danger-button" data-schedule-action="delete"${disabled}>Delete</button>
    </div>
    ${blocked ? `<p class="subtle" id="schedule-blocked">${esc(blocked)}</p>` : ''}
    <h4>Firings</h4>
    ${firings}`;
}

/**
 * Pause, resume or delete in Command. Returns what to tell the operator; the
 * caller reloads from Command either way, so nothing shows a change Command
 * did not make.
 */
export async function performScheduleAction(api, org, schedule, action) {
  const name = `“${schedule.name}”`;
  try {
    if (action === 'pause') { await api.pause(org, schedule.scheduleId); return { ok: true, kind: 'info', message: `Paused ${name}. It will not fire until resumed.` }; }
    if (action === 'resume') {
      const resumed = await api.resume(org, schedule.scheduleId);
      const next = resumed?.nextRunAt ? ` Next firing: ${formatIn(resumed.nextRunAt, scheduleZone(resumed))}.` : '';
      return { ok: true, kind: 'info', message: `Resumed ${name}.${next}` };
    }
    if (action === 'delete') { await api.remove(org, schedule.scheduleId); return { ok: true, kind: 'info', message: `Deleted ${name}. It will not fire again; its past runs are kept.` }; }
    return { ok: false, kind: 'error', message: `Unknown action ${action}.` };
  } catch (error) {
    const verb = { pause: 'pause schedules', resume: 'resume schedules', delete: 'delete schedules' }[action] || 'change schedules';
    return { ok: false, kind: 'error', status: error.status, message: scheduleErrorMessage(error, verb) };
  }
}
