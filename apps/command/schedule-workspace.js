import {
  createScheduleApi, canReadSchedules, canManageSchedules, MISSED_POLICIES, CONCURRENCY_POLICIES, CRON_PRESETS,
  timeZones, scheduleBody, formValues, scheduleErrorMessage, renderScheduleCard, renderScheduleDetail,
  performScheduleAction, actionBlock
} from './schedules.js';

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const FIELDS = ['name', 'missionId', 'repository', 'prompt', 'title', 'nodeId', 'cron', 'timezone', 'runAt'];

/**
 * The Schedules workspace: an organization's mission schedules from Command,
 * their firings, and the actions on them. Every change is sent to Command and
 * the view is then reloaded from it: nothing shows a change Command refused.
 */
export function mountScheduleWorkspace({ api = createScheduleApi(), config = {}, getNodes = () => [], getGrants = () => ({}), getMissionIds = () => [], onOpenRun = () => {}, runHref = null } = {}) {
  let schedules = [];
  let detail = null;
  let selectedId = null;
  let editing = null;
  let listGeneration = 0;
  let detailGeneration = 0;
  let loaded = false;

  const orgId = () => $('schedule-org').value;
  const offline = () => navigator.onLine === false;
  const canManage = () => canManageSchedules(getGrants(), orgId());
  const setState = (message, kind = 'info') => {
    $('schedule-state').textContent = message;
    $('schedule-state').className = `mission-state state-${kind}`;
  };

  function discoverOrganizations() {
    const fromNodes = getNodes().map((node) => node.organizationId).filter(Boolean);
    const fromConfig = [config.organizationId, ...(config.organizationIds || [])].filter(Boolean);
    const fromGrants = Object.keys(getGrants()).filter((id) => id !== '*');
    const organizations = [...new Set([...fromConfig, ...fromGrants, ...fromNodes])].filter((id) => canReadSchedules(getGrants(), id)).sort((a, b) => a.localeCompare(b));
    const previous = orgId();
    $('schedule-org').innerHTML = organizations.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join('');
    if (organizations.includes(previous)) $('schedule-org').value = previous;
    else if (organizations.length) $('schedule-org').value = organizations[0];
    $('schedule-org').disabled = organizations.length < 2;
    renderNewButton();
    if (!organizations.length) {
      schedules = []; detail = null; selectedId = null;
      setState('No organization with read access is available to this operator. Ask an organization administrator for organization.read.', 'error');
      $('schedule-list').replaceChildren();
      $('schedules-empty').hidden = true;
      $('schedule-count').textContent = '';
      clearDetail('Schedule access is not available.');
      return false;
    }
    return true;
  }

  function renderNewButton() {
    const blocked = actionBlock({ canManage: canManage(), offline: offline(), status: 'active' });
    $('schedule-new').disabled = Boolean(blocked) || !orgId();
    $('schedule-new').title = blocked;
  }

  function clearDetail(message = 'Choose a schedule to see when it fires and the runs it started.') {
    $('schedule-detail').innerHTML = `<p class="eyebrow">SELECT A SCHEDULE</p><h3 id="schedule-detail-title">Schedule details</h3><p class="subtle">${esc(message)}</p>`;
  }

  function renderList() {
    $('schedule-count').textContent = `${schedules.length} ${schedules.length === 1 ? 'schedule' : 'schedules'}`;
    $('schedule-list').innerHTML = schedules.map((schedule) => renderScheduleCard(schedule, schedule.scheduleId === selectedId)).join('');
    $('schedules-empty').hidden = schedules.length !== 0;
    $('schedules-empty').textContent = canManage() ? 'No schedules yet. Use New schedule to run a mission on a timetable.' : 'No schedules yet.';
  }

  function renderDetail() {
    if (!detail) { clearDetail(); return; }
    const focused = document.activeElement?.closest?.('#schedule-detail') ? document.activeElement.dataset.scheduleAction || document.activeElement.dataset.openRun : null;
    $('schedule-detail').innerHTML = renderScheduleDetail(detail, { canManage: canManage(), offline: offline(), runHref });
    if (focused) $('schedule-detail').querySelector(`[data-schedule-action="${CSS.escape(focused)}"], [data-open-run="${CSS.escape(focused)}"]`)?.focus();
  }

  async function loadDetail(id) {
    const mine = ++detailGeneration;
    selectedId = id;
    renderList();
    try {
      const fetched = await api.get(orgId(), id);
      if (mine !== detailGeneration) return;
      detail = fetched;
      renderDetail();
    } catch (error) {
      if (mine !== detailGeneration) return;
      detail = null;
      clearDetail(error.status === 404 ? 'This schedule no longer exists.' : scheduleErrorMessage(error, 'read schedules'));
      if (error.status === 404) await refresh({ quiet: true });
    }
  }

  async function refresh({ quiet = false } = {}) {
    if (!discoverOrganizations()) return;
    const organization = orgId();
    const mine = ++listGeneration;
    if (!quiet) setState('Loading schedules…');
    try {
      const listed = await api.list(organization);
      if (mine !== listGeneration || organization !== orgId()) return;
      schedules = listed;
      loaded = true;
      if (!schedules.some((schedule) => schedule.scheduleId === selectedId)) selectedId = schedules[0]?.scheduleId || null;
      renderList();
      if (!quiet) setState(schedules.length ? `${schedules.length} ${schedules.length === 1 ? 'schedule' : 'schedules'} in ${organization}.` : `No schedules in ${organization} yet.`);
      if (selectedId) await loadDetail(selectedId);
      else { detail = null; clearDetail(schedules.length ? undefined : 'Nothing is scheduled in this organization.'); }
    } catch (error) {
      if (mine !== listGeneration) return;
      const message = error.status === 401 ? 'Your Command session ended. Sign in again.'
        : error.status === 403 ? 'Your operator account does not have organization.read for this organization.'
          : offline() ? 'You are offline. Schedules will load when the connection is back.'
            : error.status === 503 ? 'Command\'s schedule store is unavailable. Try again shortly.'
              : `Command could not load schedules: ${error.message}`;
      setState(loaded ? `${message} What you see may be out of date.` : message, error.status === 503 || offline() ? 'warning' : 'error');
      if (!loaded) {
        $('schedule-list').replaceChildren();
        $('schedules-empty').hidden = false;
        $('schedules-empty').textContent = 'Schedules could not be loaded.';
        clearDetail('Schedule data is unavailable.');
      }
    }
  }

  async function act(action, button) {
    if (!detail) return;
    const schedule = detail.schedule;
    if (actionBlock({ canManage: canManage(), offline: offline(), status: schedule.status })) return;
    if (action === 'edit') { openForm(schedule); return; }
    if (action === 'delete' && !window.confirm(`Delete “${schedule.name}”?\n\nIt will not fire again. Runs it already started are kept.`)) return;
    button.disabled = true;
    setState(`Sending ${action} to Command…`);
    const result = await performScheduleAction(api, orgId(), schedule, action);
    setState(result.message, result.kind);
    if (result.ok && action === 'delete') selectedId = null;
    await refresh({ quiet: true });
  }

  // The form.
  function fillOptions() {
    $('sf-timezone').innerHTML = timeZones().map((zone) => `<option value="${esc(zone)}">${esc(zone)}</option>`).join('');
    $('sf-preset').innerHTML = `<option value="">Choose…</option>${CRON_PRESETS.map((preset) => `<option value="${esc(preset.cron)}">${esc(preset.label)} (${esc(preset.cron)})</option>`).join('')}`;
    const radios = (name, policies) => policies.map((policy, index) => `<label class="policy-option"><input type="radio" name="${name}" value="${esc(policy.value)}"${index === 0 ? ' checked' : ''} aria-describedby="sf-${name}-${esc(policy.value)}" /> <strong>${esc(policy.label)}</strong> <small id="sf-${name}-${esc(policy.value)}">${esc(policy.help)}</small></label>`).join('');
    $('sf-missed').innerHTML = radios('missedPolicy', MISSED_POLICIES);
    $('sf-concurrency').innerHTML = radios('concurrencyPolicy', CONCURRENCY_POLICIES);
    let zone = 'UTC';
    try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { /* keep UTC */ }
    $('sf-runAt-help').textContent = `In your browser's time zone (${zone}). Command stores it in UTC.`;
  }

  function showKind() {
    const once = $('schedule-form').elements.kind.value === 'once';
    $('sf-recurring').hidden = once;
    $('sf-once').hidden = !once;
  }

  function clearErrors() {
    $('schedule-form-error').hidden = true;
    for (const field of FIELDS) {
      const input = $(`sf-${field}`);
      input?.removeAttribute('aria-invalid');
      const error = $(`sf-${field}-error`);
      if (error) error.textContent = '';
    }
  }

  function openForm(schedule = null) {
    editing = schedule;
    fillOptions();
    const form = $('schedule-form');
    form.reset();
    clearErrors();
    const values = schedule ? formValues(schedule) : { kind: 'recurring', timezone: $('sf-timezone').options[0]?.value || 'UTC', missedPolicy: 'skip', concurrencyPolicy: 'skip' };
    for (const field of FIELDS) if (values[field] !== undefined && form.elements[field]) form.elements[field].value = values[field];
    form.elements.kind.value = values.kind;
    form.elements.missedPolicy.value = values.missedPolicy;
    form.elements.concurrencyPolicy.value = values.concurrencyPolicy;
    $('sf-missions').innerHTML = getMissionIds().map((id) => `<option value="${esc(id)}"></option>`).join('');
    $('sf-nodes').innerHTML = getNodes().filter((node) => node.organizationId === orgId()).map((node) => `<option value="${esc(node.nodeId)}"></option>`).join('');
    $('schedule-form-title').textContent = schedule ? `Edit “${schedule.name}”` : 'New schedule';
    showKind();
    $('schedule-dialog').showModal();
    $('sf-name').focus();
  }

  async function submit(event) {
    event.preventDefault();
    clearErrors();
    const form = $('schedule-form');
    const values = Object.fromEntries(new FormData(form).entries());
    const { body, errors } = scheduleBody(values);
    if (errors) {
      for (const [field, message] of Object.entries(errors)) {
        $(`sf-${field}`)?.setAttribute('aria-invalid', 'true');
        const slot = $(`sf-${field}-error`);
        if (slot) slot.textContent = message;
      }
      $('schedule-form-error').textContent = `Fix ${Object.keys(errors).length === 1 ? 'one field' : `${Object.keys(errors).length} fields`} before saving.`;
      $('schedule-form-error').hidden = false;
      $(`sf-${Object.keys(errors)[0]}`)?.focus();
      return;
    }
    $('schedule-save').disabled = true;
    try {
      const saved = editing ? await api.update(orgId(), editing.scheduleId, editing.revision, body) : await api.create(orgId(), body);
      $('schedule-dialog').close();
      selectedId = saved.scheduleId;
      setState(`${editing ? 'Saved' : 'Created'} “${saved.name}”.${saved.nextRunAt ? ` Next firing calculated by Command: ${new Date(saved.nextRunAt).toISOString().replace('T', ' ').slice(0, 16)} UTC.` : ''}`);
      editing = null;
      await refresh({ quiet: true });
      $(`schedule-list`).querySelector(`[data-schedule-select="${CSS.escape(saved.scheduleId)}"]`)?.focus();
    } catch (error) {
      let message = scheduleErrorMessage(error, editing ? 'edit schedules' : 'create schedules');
      if (editing && error.status === 409) {
        // Someone saved first: take their revision, so that saving again is a
        // deliberate choice to replace their change with this form's values.
        try {
          const latest = await api.get(orgId(), editing.scheduleId);
          editing = latest.schedule;
          message = `Someone changed “${editing.name}” while you were editing (now revision ${editing.revision}). Save again to replace their change with yours, or Cancel to keep theirs.`;
        } catch { /* keep the general message */ }
      }
      $('schedule-form-error').textContent = message;
      $('schedule-form-error').hidden = false;
      if (error.status === 409 || error.status === 404) void refresh({ quiet: true });
    } finally {
      $('schedule-save').disabled = false;
    }
  }

  $('schedule-org').addEventListener('change', () => { selectedId = null; detail = null; loaded = false; void refresh(); });
  $('schedule-refresh').addEventListener('click', () => void refresh());
  $('schedule-new').addEventListener('click', () => openForm());
  $('schedule-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-schedule-select]');
    if (button) void loadDetail(button.dataset.scheduleSelect);
  });
  $('schedule-detail').addEventListener('click', (event) => {
    const run = event.target.closest('[data-open-run]');
    if (run) { onOpenRun(orgId(), run.dataset.openRun); return; }
    const action = event.target.closest('[data-schedule-action]');
    if (action && !action.disabled) void act(action.dataset.scheduleAction, action);
  });
  $('schedule-form').addEventListener('submit', (event) => void submit(event));
  $('schedule-form').addEventListener('change', (event) => { if (event.target.name === 'kind') showKind(); });
  $('sf-preset').addEventListener('change', (event) => { if (event.target.value) $('sf-cron').value = event.target.value; });
  $('schedule-cancel').addEventListener('click', () => { editing = null; $('schedule-dialog').close(); });
  const connectivity = () => { renderNewButton(); renderDetail(); if (offline()) setState('You are offline. Changes are disabled; what you see may be out of date.', 'warning'); else if (loaded) void refresh({ quiet: true }); };
  window.addEventListener('online', connectivity);
  window.addEventListener('offline', connectivity);

  return {
    refresh,
    updateAccess() { if (discoverOrganizations()) { renderList(); renderDetail(); } }
  };
}
