import { createMissionApi, orderedActivity, activityForEvent, runConnectionState, replayRunActivity, loadRunActivity, canDecideApproval, canCancelRun } from './mission.js';
import { activityEntryFromEvent, buildActivityTree, orderedActivityEntries, renderActivityTree } from './activity.js';
import { buildSonarModel, renderSonarView } from './sonar.js';
import { renderSonarReportPanel } from './sonar-report.js';

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const date = (value) => value ? new Date(value).toLocaleString() : 'Time not reported';
const label = (value) => String(value || 'unknown').replace(/[_-]+/g, ' ');
const rowsOf = (value) => Object.values(value || {});
const detailRunId = (entry) => entry?.event?.runId || entry?.event?.data?.runId || entry?.event?.data?.activity?.runId || '';

/** Attach the organization scoped mission workspace to the Command console. */
export function mountMissionWorkspace({ api = createMissionApi(), config = {}, getNodes = () => [], getGrants = () => ({}), onOpenNode = () => {} } = {}) {
  let organizations = [];
  let runs = [];
  let selected = null;
  let projection = null;
  let activity = [];
  let typed = { state: 'idle', activities: [] };
  let closeStream = null;
  let cursor = 0;
  let streamState = 'loading';
  let loading = false;
  let queuedRefresh = false;
  let queuedRefreshOptions = {};
  let detailGeneration = 0;
  let approvalKeys = new Map();
  let runFilter = '';
  let shownLimit = 100;
  let activityView = 'tree';
  let sonarTimer = null;
  let sonar = { playing: false, speed: 10, playheadIndex: null, followLive: true, selectedTaskId: '', selectedSector: '', tab: 'highlights' };
  const resolveBillingUrl = () => {
    try {
      const fromQuery = new URLSearchParams(window.location.search).get('billing_url');
      if (fromQuery) {
        sessionStorage.setItem('agentux_sonar_billing_url', fromQuery);
        return fromQuery.replace(/\/+$/, '');
      }
      const stored = sessionStorage.getItem('agentux_sonar_billing_url');
      if (stored) return stored.replace(/\/+$/, '');
    } catch { /* ignore storage/location errors */ }
    return String(config.billingUrl || '').replace(/\/+$/, '');
  };
  let sonarReportState = { status: 'none', report: null, error: '', unlocking: false, checkingOut: false, billingUrl: resolveBillingUrl() };

  function stopSonarPlayback() {
    if (sonarTimer !== null) {
      clearInterval(sonarTimer);
      sonarTimer = null;
    }
    sonar.playing = false;
  }

  function sonarCursors() {
    return [...new Set(orderedActivityEntries(typed.activities).map((entry) => entry.cursor))];
  }

  function startSonarPlayback() {
    stopSonarPlayback();
    const cursors = sonarCursors();
    if (!cursors.length) return;
    if (sonar.playheadIndex === null || sonar.playheadIndex >= cursors.length - 1) {
      sonar.playheadIndex = 0;
    }
    sonar.followLive = false;
    sonar.playing = true;
    const intervalMs = Math.max(40, Math.round(600 / (sonar.speed || 10)));
    sonarTimer = setInterval(() => {
      const latest = sonarCursors();
      if (!latest.length || sonar.playheadIndex >= latest.length - 1) {
        stopSonarPlayback();
        renderTyped();
        return;
      }
      sonar.playheadIndex += 1;
      if (sonar.playheadIndex >= latest.length - 1) {
        stopSonarPlayback();
      }
      renderTyped();
    }, intervalMs);
    renderTyped();
  }

  const orgId = () => $('mission-org').value;
  const capabilities = (org, capability) => (getGrants()[org] || getGrants()['*'] || []).includes(capability);
  const setStream = (state) => {
    streamState = state;
    const text = { live: 'Live', reconnecting: 'Reconnecting', stale: 'Stale data', unavailable: 'Unavailable', offline: 'Offline', loading: 'Loading' }[state] || label(state);
    $('mission-stream').textContent = text;
    $('mission-stream').className = `stream-state stream-${state}`;
  };
  const setState = (message, kind = 'info') => {
    $('mission-state').textContent = message;
    $('mission-state').className = `mission-state state-${kind}`;
  };

  function discoverOrganizations() {
    const fromNodes = getNodes().map((node) => node.organizationId).filter(Boolean);
    const fromConfig = [config.organizationId, ...(config.organizationIds || [])].filter(Boolean);
    const fromGrants = Object.keys(getGrants()).filter((id) => id !== '*');
    organizations = [...new Set([...fromConfig, ...fromGrants, ...fromNodes])]
      .filter((id) => capabilities(id, 'organization.read'))
      .sort((a, b) => a.localeCompare(b));
    const previous = orgId();
    $('mission-org').innerHTML = organizations.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join('');
    if (organizations.includes(previous)) $('mission-org').value = previous;
    else if (organizations.length) $('mission-org').value = organizations[0];
    $('mission-org').disabled = organizations.length < 2;
    if (!organizations.length) {
      closeStream?.(); closeStream = null;
      setStream('unavailable');
      setState('No organization with run read access is available to this operator. Ask an organization administrator for organization.read.', 'error');
      $('mission-runs').replaceChildren();
      $('runs-empty').hidden = true;
      clearDetail('Run access is not available.');
      return false;
    }
    return true;
  }

  function clearDetail(message = 'Choose a run to inspect its steps, approvals, artifacts and activity.') {
    $('run-title').textContent = 'Run details';
    $('run-description').textContent = message;
    $('run-steps').replaceChildren();
    $('run-cancel').hidden = true;
    $('mission-activity').replaceChildren();
    $('activity-count').textContent = '';
    $('activity-empty').hidden = false;
    $('activity-empty').textContent = message;
    $('mission-approvals').innerHTML = '<p class="subtle">Select a run to see its approvals.</p>';
    $('mission-artifacts').innerHTML = '<p class="subtle">Select a run to see its results.</p>';
    $('mission-node').innerHTML = '<p class="subtle">Node information appears with a selected run.</p>';
    typed = { state: 'idle', activities: [] };
    stopSonarPlayback();
    sonar = { playing: false, speed: 10, playheadIndex: null, followLive: true, selectedTaskId: '', selectedSector: '', tab: 'highlights' };
    sonarReportState = { status: 'none', report: null, error: '', unlocking: false, checkingOut: false, billingUrl: resolveBillingUrl() };
    renderSonarReport();
    renderTyped(message);
  }

  function renderSonarReport() {
    const el = $('mission-sonar-report');
    if (el) el.innerHTML = renderSonarReportPanel(sonarReportState);
  }

  async function claimReturningCheckout(organization, runId) {
    const billingUrl = resolveBillingUrl();
    if (!billingUrl || typeof api.unlockSonarReport !== 'function') return;
    let params;
    try { params = new URLSearchParams(window.location.search); } catch { return; }
    const sessionId = params.get('sonar_session');
    const qOrg = params.get('sonar_org');
    const qRun = params.get('sonar_run');
    if (!sessionId || (qOrg && qOrg !== organization) || (qRun && qRun !== runId)) return;
    const res = await fetch(`${billingUrl}/v1/unlock-tokens/${encodeURIComponent(sessionId)}`);
    if (!res.ok) return;
    const { unlockToken } = await res.json();
    if (!unlockToken) return;
    await api.unlockSonarReport(organization, runId, unlockToken);
    params.delete('sonar_session');
    params.delete('sonar_org');
    params.delete('sonar_run');
    const clean = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}${window.location.hash}`;
    window.history.replaceState({}, '', clean);
  }

  async function refreshSonarReport(organization, runId, generation) {
    const billingUrl = resolveBillingUrl();
    if (typeof api.sonarReport !== 'function') {
      sonarReportState = { status: 'none', report: null, error: '', unlocking: false, checkingOut: false, billingUrl };
      renderSonarReport();
      return;
    }
    sonarReportState = { status: 'loading', report: null, error: '', unlocking: false, checkingOut: false, billingUrl };
    renderSonarReport();
    try {
      await claimReturningCheckout(organization, runId).catch(() => {});
      const res = await api.sonarReport(organization, runId, 'full');
      if (generation !== undefined && generation !== detailGeneration) return;
      if (res.status === 200) sonarReportState = { status: 'unlocked', report: res.report, error: '', unlocking: false, checkingOut: false, billingUrl };
      else if (res.status === 402) sonarReportState = { status: 'locked', report: res.report, error: '', unlocking: false, checkingOut: false, billingUrl };
      else sonarReportState = { status: 'none', report: null, error: '', unlocking: false, checkingOut: false, billingUrl };
    } catch (error) {
      if (generation !== undefined && generation !== detailGeneration) return;
      sonarReportState = { status: 'error', report: null, error: error.message, unlocking: false, checkingOut: false, billingUrl };
    }
    renderSonarReport();
  }

  const FRESHNESS = { fresh: 'node reporting', degraded: 'node reporting intermittently', stale: 'node not reporting: this may be out of date', unknown: 'node presence unknown' };

  /** The typed task and delegation tree or Sonar view, or why there is none. */
  function renderTyped(idleMessage = 'Select a run to load its agent activity.') {
    const tree = buildActivityTree(typed.activities);
    const panel = $('agent-activity');
    const sonarPanel = $('agent-sonar');
    for (const btn of document.querySelectorAll('#activity-view-toggle [data-activity-view]')) {
      btn.setAttribute('aria-selected', btn.dataset.activityView === activityView ? 'true' : 'false');
    }
    const empty = (text) => {
      panel.replaceChildren();
      panel.hidden = true;
      if (sonarPanel) { sonarPanel.replaceChildren(); sonarPanel.hidden = true; }
      $('agent-activity-empty').hidden = false;
      $('agent-activity-empty').textContent = text;
    };
    const notices = [];
    if (typed.historyGap) notices.push(`The node's history before sequence ${typed.historyGap.throughSequence} could not be verified, so activity from that period may be missing.`);
    if (typed.truncated) notices.push('This run has more typed activity than one load returns. The tree shows the loaded part and continues with live events.');
    $('agent-activity-notice').hidden = notices.length === 0;
    $('agent-activity-notice').textContent = notices.join(' ');
    $('agent-activity-meta').textContent = typed.state === 'ready'
      ? `${tree.count} ${tree.count === 1 ? 'event' : 'events'}${tree.nodes.length ? ` · ${tree.nodes.join(', ')}` : ''}${typed.freshness ? ` · ${FRESHNESS[typed.freshness] || typed.freshness}` : ''}`
      : '';
    if (typed.state === 'idle') return empty(idleMessage);
    if (typed.state === 'loading') return empty('Loading agent activity…');
    if (typed.state === 'denied') return empty('Command denied access to this run\'s agent activity.');
    if (typed.state === 'error') return empty(`Agent activity is unavailable: ${typed.error}. The run timeline below still shows what Command recorded.`);
    if (typed.state === 'unsupported') return empty('This Command does not serve typed agent activity. The run timeline below shows what it recorded.');
    if (!tree.count) return empty('No typed agent activity has been reported for this run. Nodes that do not send execution.activity.v1 report only the run timeline below.');
    $('agent-activity-empty').hidden = true;
    $('agent-activity-empty').textContent = '';

    if (activityView === 'sonar' && sonarPanel) {
      panel.hidden = true;
      sonarPanel.hidden = false;
      const cursors = sonarCursors();
      if (sonar.followLive || sonar.playheadIndex === null || sonar.playheadIndex >= cursors.length) {
        sonar.playheadIndex = Math.max(0, cursors.length - 1);
      }
      const playheadCursor = cursors.length ? cursors[sonar.playheadIndex] : Infinity;
      const model = buildSonarModel(typed.activities, {
        playheadCursor,
        selectedTaskId: sonar.selectedTaskId,
        selectedSector: sonar.selectedSector
      });
      sonarPanel.innerHTML = renderSonarView(model, sonar);
      return;
    }

    if (sonarPanel) { sonarPanel.hidden = true; sonarPanel.replaceChildren(); }
    panel.hidden = false;
    // A live event redraws the tree: keep what the operator collapsed and
    // where the keyboard focus was.
    const collapsed = new Set([...panel.querySelectorAll('details[data-task]:not([open])')].map((d) => d.dataset.task));
    const focused = panel.contains(document.activeElement) ? document.activeElement.closest('details[data-task]')?.dataset.task : null;
    panel.innerHTML = renderActivityTree(tree);
    for (const details of panel.querySelectorAll('details[data-task]')) {
      if (collapsed.has(details.dataset.task)) details.open = false;
      if (focused !== null && focused !== undefined && details.dataset.task === focused) details.querySelector('summary')?.focus();
    }
  }

  function visibleRuns() {
    const needle = runFilter.trim().toLocaleLowerCase();
    return runs.filter((run) => {
      if (!needle) return true;
      const steps = rowsOf(run.steps).map((step) => `${step.nodeId} ${step.error}`).join(' ');
      return [run.runId, run.missionId, run.workflowId, run.status, run.step, run.input?.title, steps].join(' ').toLocaleLowerCase().includes(needle);
    });
  }

  function renderRuns() {
    const filtered = visibleRuns();
    $('run-count').textContent = `${filtered.length} ${filtered.length === 1 ? 'run' : 'runs'}`;
    const subset = filtered.slice(0, shownLimit);
    $('mission-runs').innerHTML = subset.map((run) => {
      const currentStep = run.steps?.[run.step];
      const nodeId = currentStep?.nodeId || '';
      const title = run.input?.title || run.missionId || run.runId;
      return `<button type="button" class="run-card ${selected?.runId === run.runId ? 'run-selected' : ''}" data-run-select="${esc(run.runId)}" aria-pressed="${selected?.runId === run.runId}">
        <span class="run-card-heading"><strong>${esc(title)}</strong><span class="run-status status-${esc(run.status)}">${esc(label(run.status))}</span></span>
        <span class="run-card-meta">${esc(run.missionId)} · ${esc(run.runId)}</span>
        <span class="run-card-meta">${currentStep ? `Step ${esc(run.step)} · attempt ${esc(currentStep.attempt || 1)}` : esc(run.step || 'No active step')}${nodeId ? ` · ${esc(nodeId)}` : ''}</span>
      </button>`;
    }).join('');
    $('runs-empty').hidden = filtered.length !== 0;
    $('runs-more').hidden = filtered.length <= subset.length;
    $('runs-more').textContent = filtered.length > subset.length ? `Showing ${subset.length} of ${filtered.length} returned runs. Command's current list API returns at most 200 newest runs.` : '';
    $('run-load-more').hidden = filtered.length <= subset.length;
  }

  function renderActivity() {
    const entries = orderedActivity(activity).filter((entry) => detailRunId(entry) === selected?.runId);
    $('activity-count').textContent = `${entries.length} ${entries.length === 1 ? 'event' : 'events'}`;
    $('activity-empty').hidden = entries.length > 0;
    $('activity-empty').textContent = entries.length ? '' : 'No recorded activity for this run in the available event log.';
    $('mission-activity').innerHTML = entries.map((entry) => {
      const item = activityForEvent(entry.event);
      return `<li class="activity-entry tone-${esc(item.tone)}"><span class="activity-marker" aria-hidden="true"></span><div class="activity-body"><div class="activity-title"><strong>${esc(item.title)}</strong><time datetime="${esc(item.time)}">${esc(date(item.time))}</time></div><p>${esc(item.detail || entry.event?.eventType || 'Command event')}</p><small>${esc(entry.event?.nodeId || 'Command')} · cursor ${esc(entry.cursor)}</small></div></li>`;
    }).join('');
  }

  function activeStepNode(run) {
    const steps = rowsOf(run?.steps);
    const current = run?.steps?.[run.step];
    return current?.nodeId ? getNodes().find((node) => node.nodeId === current.nodeId) || projection?.nodes?.find((node) => node.id === current.nodeId) : null;
  }

  function renderNode(run) {
    const step = run?.steps?.[run.step];
    const nodeId = step?.nodeId;
    if (!nodeId) {
      $('mission-node').innerHTML = '<p class="subtle">Command has not assigned a node to this step yet.</p>';
      return;
    }
    const node = activeStepNode(run);
    const isOffline = !node || node.connected === false || ['offline', 'unknown'].includes(node.presence);
    const connection = runConnectionState({ connected: !isOffline, freshness: projection?.freshness });
    const lastSeen = node?.lastHeartbeatAt || node?.lastSeenAt;
    $('mission-node').innerHTML = `<dl class="context-list"><div><dt>Node</dt><dd>${esc(nodeId)}</dd></div><div><dt>Connectivity</dt><dd><span class="node-state state-${connection}">${esc(label(connection))}</span></dd></div><div><dt>Presence</dt><dd>${esc(node?.presence || node?.status || 'not present in current node list')}</dd></div><div><dt>Last report</dt><dd>${esc(date(lastSeen))}</dd></div><div><dt>Node run</dt><dd>${esc(step?.nodeRunId || 'Not reported')}</dd></div></dl>
      ${isOffline ? '<p class="inline-warning" role="status">This node is disconnected. A successful Command response does not confirm that the node received a command.</p>' : ''}
      <button type="button" data-node-drill="${esc(nodeId)}">Open this node in Fleet</button>`;
  }

  function renderApprovals(run) {
    const approvals = (projection?.approvals || []).filter((approval) => approval.runId === run?.runId && approval.status === 'pending');
    if (!approvals.length) {
      $('mission-approvals').innerHTML = '<p class="subtle">No pending approvals for this run.</p>';
      return;
    }
    const allowed = capabilities(run.organizationId, 'approval.decide');
    const actionsAllowed = canDecideApproval(getGrants(), run.organizationId, projection?.freshness);
    $('mission-approvals').innerHTML = approvals.map((approval) => {
      const target = approval.nodeId && !String(approval.nodeId).startsWith('command') ? approval.nodeId : `run ${approval.runId}`;
      const scope = [approval.missionId && `mission ${approval.missionId}`, approval.gateId && `gate ${approval.gateId}`, approval.policy, approval.requiredPermissions && `requires ${[].concat(approval.requiredPermissions).join(', ')}`].filter(Boolean).join(' · ') || 'Scope not supplied by Command';
      const consequence = approval.action === 'approval' ? 'Approve continues the workflow; deny records a rejected gate.' : `Approve authorizes ${approval.action}; deny records a refusal.`;
      return `<article class="approval-card"><h3>${esc(approval.title || approval.action || 'Decision required')}</h3><dl class="context-list"><div><dt>Proposed operation</dt><dd>${esc(approval.action || 'Not supplied')}</dd></div><div><dt>Target</dt><dd>${esc(target)}</dd></div><div><dt>Scope</dt><dd>${esc(scope)}</dd></div></dl><p>${esc(consequence)}</p>
        ${actionsAllowed ? `<label class="reason-label">Decision reason (optional)<input type="text" maxlength="500" data-approval-reason="${esc(approval.id)}" /></label><div class="approval-actions"><button type="button" data-approval="${esc(approval.id)}" data-decision="approved">Approve</button><button type="button" class="secondary-button" data-approval="${esc(approval.id)}" data-decision="denied">Deny</button></div>` : `<p class="inline-warning">${allowed ? 'This organization projection is stale. Refresh before deciding.' : 'You can view this approval but do not have approval.decide permission in this organization.'}</p>`}</article>`;
    }).join('');
  }

  function renderArtifacts(run) {
    const artifacts = (projection?.artifacts || []).filter((artifact) => artifact.runId === run?.runId);
    if (!artifacts.length) {
      $('mission-artifacts').innerHTML = '<p class="subtle">No artifacts have been reported for this run.</p>';
      return;
    }
    $('mission-artifacts').innerHTML = `<ul class="artifact-list">${artifacts.map((artifact) => {
      const uri = artifact.uri || artifact.url || '';
      let safeLink = '';
      try { const parsed = new URL(uri, location.href); if (['http:', 'https:'].includes(parsed.protocol)) safeLink = parsed.href; } catch { /* Keep unsupported URI schemes as text. */ }
      const name = artifact.name || artifact.kind || artifact.id || 'Artifact';
      return `<li>${safeLink ? `<a href="${esc(safeLink)}" target="_blank" rel="noopener noreferrer">${esc(name)}</a>` : `<strong>${esc(name)}</strong>`}<small>${esc(artifact.kind || 'result')}${artifact.nodeId ? ` · ${esc(artifact.nodeId)}` : ''}</small></li>`;
    }).join('')}</ul>`;
  }

  function renderRun(run) {
    if (!run) { clearDetail(); return; }
    selected = run;
    const title = run.input?.title || run.missionId || run.runId;
    const current = run.steps?.[run.step];
    $('run-title').textContent = title;
    $('run-description').textContent = `${label(run.status)} · ${run.runId} · mission ${run.missionId} · workflow ${run.workflowId} · updated ${date(run.updatedAt)}`;
    const steps = Object.entries(run.steps || {});
    $('run-steps').innerHTML = steps.length ? `<h3>Steps and attempts</h3><ol class="step-list">${steps.map(([stepId, step]) => `<li><strong>${esc(stepId)}</strong><span>${esc(label(step.status))}</span><small>Attempt ${esc(step.attempt || 1)}${step.nodeId ? ` · ${esc(step.nodeId)}` : ''}${step.approvalId ? ` · approval ${esc(step.approvalId)}` : ''}${step.error ? ` · ${esc(step.error)}` : ''}</small></li>`).join('')}</ol>` : '<p class="subtle">No step attempts recorded yet.</p>';
    const canCancel = canCancelRun(getGrants(), run.organizationId, run.status, projection?.freshness);
    $('run-cancel').hidden = !canCancel;
    $('run-cancel').disabled = loading;
    $('run-cancel').textContent = current?.nodeId ? 'Cancel run in Command' : 'Cancel run';
    renderActivity(); renderApprovals(run); renderArtifacts(run); renderNode(run);
  }

  async function fetchRunDetail(run) {
    const generation = ++detailGeneration;
    const organization = orgId();
    closeStream?.(); closeStream = null;
    selected = run;
    activity = [];
    cursor = 0;
    projection = null;
    typed = { state: 'loading', activities: [] };
    renderRun(run);
    renderTyped();
    void refreshSonarReport(organization, run.runId, generation);
    $('activity-empty').textContent = 'Loading durable activity…';
    $('activity-notice').hidden = true;
    try {
      const [detail, currentProjection, replayed, typedLoad] = await Promise.all([
        api.run(organization, run.runId), api.projection(organization), replayRunActivity(api, organization, run),
        loadRunActivity(api, organization, run.runId).catch((error) => ({ error }))
      ]);
      if (generation !== detailGeneration) return;
      selected = detail;
      projection = currentProjection;
      cursor = replayed.cursor;
      activity = replayed.events;
      if (typedLoad.error) {
        const denied = typedLoad.error.status === 401 || typedLoad.error.status === 403;
        typed = { state: denied ? 'denied' : 'error', activities: [], error: typedLoad.error.message };
      } else if (!typedLoad.available) {
        typed = { state: 'unsupported', activities: [] };
      } else {
        typed = { state: 'ready', activities: typedLoad.activities, freshness: typedLoad.freshness, historyGap: typedLoad.historyGap, truncated: typedLoad.truncated };
      }
      $('activity-notice').hidden = !replayed.truncated;
      if (replayed.truncated) $('activity-notice').textContent = 'This run has more than 50,000 organization events since it started. The timeline shows the replayed portion and continues with live events.';
      renderRun(detail);
      renderTyped();
      if (projection.freshness === 'stale') setStream('stale');
      else if (streamState !== 'offline') setStream('reconnecting');
      closeStream = await api.follow(organization, cursor, {
        onState: (state) => {
          if (generation !== detailGeneration) return;
          if (navigator.onLine === false) setStream('offline');
          else if (state !== 'live' || projection?.freshness !== 'stale') setStream(state);
        },
        onEvent: (entry) => {
          if (generation !== detailGeneration) return;
          cursor = Math.max(cursor, entry.cursor || 0);
          if (detailRunId(entry) === selected?.runId) {
            activity = orderedActivity([...activity, entry]);
            renderActivity();
            const typedEntry = activityEntryFromEvent(entry.cursor, entry.event);
            if (typedEntry && typed.state === 'ready') {
              typed = { ...typed, activities: [...typed.activities, typedEntry] };
              renderTyped();
            }
          }
          if (entry.event?.eventType?.startsWith('mission.run.') || entry.event?.eventType?.startsWith('approval.')) {
            void refresh({ keepSelection: true, quiet: true });
          }
        }
      });
    } catch (error) {
      if (generation !== detailGeneration) return;
      const denied = error.status === 401 || error.status === 403;
      setStream(navigator.onLine === false ? 'offline' : 'unavailable');
      setState(denied ? 'You do not have permission to inspect this run and its event history.' : `Could not load run details: ${error.message}`, 'error');
      $('activity-empty').textContent = denied ? 'Access to this run was denied by Command.' : `Activity unavailable: ${error.message}`;
      $('activity-empty').hidden = false;
    }
  }

  async function refresh(options = {}) {
    const { keepSelection = true, quiet = false } = options;
    if (!discoverOrganizations()) return;
    if (loading) { queuedRefresh = true; queuedRefreshOptions = options; return; }
    loading = true;
    const oldRunId = keepSelection ? selected?.runId : null;
    if (!quiet) { setState('Loading runs and node context…'); setStream('loading'); }
    try {
      const organization = orgId();
      const [listed, currentProjection] = await Promise.all([api.runs(organization), api.projection(organization)]);
      if (organization !== orgId()) { queuedRefresh = true; queuedRefreshOptions = options; return; }
      runs = listed;
      projection = currentProjection;
      if (!quiet) setState(currentProjection.freshness === 'stale' ? 'Command reports a stale organization projection. Actions are disabled until it refreshes.' : `${runs.length} runs loaded for ${organization}.`, currentProjection.freshness === 'stale' ? 'warning' : 'info');
      renderRuns();
      const choice = runs.find((run) => run.runId === oldRunId) || runs.find((run) => run.runId === selected?.runId) || runs[0];
      const detailChanged = Number(choice?.revision) !== Number(selected?.revision);
      if (choice && (!selected || choice.runId !== selected.runId || !quiet || detailChanged)) await fetchRunDetail(choice);
      else if (!choice) { closeStream?.(); closeStream = null; selected = null; clearDetail('No run is selected.'); setStream(currentProjection.freshness === 'stale' ? 'stale' : 'live'); }
      if (!runs.length) setState('No runs have been recorded for this organization yet.', 'info');
    } catch (error) {
      detailGeneration += 1;
      closeStream?.(); closeStream = null;
      if (error.status === 401) setState('Sign in to Command to inspect mission runs.', 'error');
      else if (error.status === 403) setState('Your operator account does not have organization.read for this organization.', 'error');
      else setState(`Command could not load runs: ${error.message}`, 'error');
      setStream(navigator.onLine === false ? 'offline' : 'unavailable');
      $('mission-runs').replaceChildren(); $('runs-empty').hidden = false; $('runs-empty').textContent = 'Runs could not be loaded. Retry when Command is available.';
      clearDetail('Run data is unavailable.');
    } finally {
      loading = false;
      $('run-cancel').disabled = false;
      if (queuedRefresh) {
        const nextOptions = queuedRefreshOptions;
        queuedRefresh = false;
        queuedRefreshOptions = {};
        void refresh(nextOptions);
      }
    }
  }

  async function decide(button) {
    const approvalId = button.dataset.approval;
    const decision = button.dataset.decision;
    if (!selected || !canDecideApproval(getGrants(), selected.organizationId, projection?.freshness)) return;
    const title = decision === 'approved' ? 'Approve this operation?' : 'Deny this operation?';
    const consequence = decision === 'approved' ? 'Approval is recorded and the mission workflow may continue.' : 'Denial is recorded and the mission gate will fail.';
    if (!window.confirm(`${title}\n\n${consequence}`)) return;
    const keyId = `${selected.organizationId}:${approvalId}:${decision}`;
    if (!approvalKeys.has(keyId)) approvalKeys.set(keyId, crypto.randomUUID());
    const reason = document.querySelector(`[data-approval-reason="${CSS.escape(approvalId)}"]`)?.value || '';
    button.disabled = true;
    try {
      await api.resolveApproval(selected.organizationId, approvalId, decision, reason, approvalKeys.get(keyId));
      setState(`Command recorded the ${decision} decision for ${approvalId}.`, 'info');
      approvalKeys.delete(keyId);
      await refresh({ keepSelection: true, quiet: true });
    } catch (error) {
      const message = error.status === 403 ? 'Command denied this decision. Check approval.decide access for this organization.' : error.status === 409 ? 'This approval has already changed. Refreshing its current state.' : `Command did not confirm the decision: ${error.message}`;
      setState(message, 'error');
      if (error.status === 409) { approvalKeys.delete(keyId); await refresh({ keepSelection: true, quiet: true }); }
      else button.disabled = false;
    }
  }

  async function cancelRun() {
    if (!selected || !capabilities(selected.organizationId, 'node.command') || projection?.freshness === 'stale') return;
    if (!window.confirm(`Cancel ${selected.runId} in Command? The remote node may be disconnected; this records the Command run state and cannot confirm a remote process stopped.`)) return;
    $('run-cancel').disabled = true;
    try {
      const result = await api.cancel(selected.organizationId, selected.runId);
      setState(`Command recorded cancellation for ${result.runId || selected.runId}. A disconnected node may not have received the request.`, 'warning');
      await refresh({ keepSelection: true, quiet: true });
    } catch (error) {
      setState(`Command did not confirm cancellation: ${error.message}`, 'error');
      $('run-cancel').disabled = false;
    }
  }

  $('mission-org').addEventListener('change', () => { selected = null; void refresh({ keepSelection: false }); });
  $('mission-search').addEventListener('input', (event) => { runFilter = event.target.value; shownLimit = 100; renderRuns(); });
  $('run-load-more').addEventListener('click', () => { shownLimit += 100; renderRuns(); });
  $('mission-refresh').addEventListener('click', () => void refresh({ keepSelection: true }));
  $('mission-runs').addEventListener('click', (event) => {
    const button = event.target.closest('[data-run-select]');
    if (!button) return;
    const run = runs.find((candidate) => candidate.runId === button.dataset.runSelect);
    if (run) void fetchRunDetail(run);
    renderRuns();
  });
  $('mission-approvals').addEventListener('click', (event) => {
    const button = event.target.closest('[data-approval]');
    if (button) void decide(button);
  });
  $('mission-node').addEventListener('click', (event) => {
    const button = event.target.closest('[data-node-drill]');
    if (button) onOpenNode(button.dataset.nodeDrill);
  });
  $('run-cancel').addEventListener('click', () => void cancelRun());
  $('activity-view-toggle')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-activity-view]');
    if (!button) return;
    const next = button.dataset.activityView;
    if (next !== 'tree' && next !== 'sonar') return;
    activityView = next;
    if (next === 'tree') stopSonarPlayback();
    renderTyped();
  });
  $('agent-sonar')?.addEventListener('click', (event) => {
    const actionBtn = event.target.closest('[data-sonar-action]');
    if (actionBtn) {
      const action = actionBtn.dataset.sonarAction;
      if (action === 'toggle-play') {
        if (sonar.playing) { stopSonarPlayback(); renderTyped(); }
        else startSonarPlayback();
      } else if (action === 'live') {
        stopSonarPlayback();
        sonar.followLive = true;
        const cursors = sonarCursors();
        sonar.playheadIndex = Math.max(0, cursors.length - 1);
        renderTyped();
      } else if (action === 'clear-sector') {
        sonar.selectedSector = '';
        renderTyped();
      }
      return;
    }
    const speedBtn = event.target.closest('[data-sonar-speed]');
    if (speedBtn) {
      sonar.speed = Number(speedBtn.dataset.sonarSpeed) || 10;
      sonar.followLive = false;
      if (sonar.playing) startSonarPlayback();
      else renderTyped();
      return;
    }
    const tabBtn = event.target.closest('[data-sonar-tab]');
    if (tabBtn) {
      sonar.tab = tabBtn.dataset.sonarTab;
      renderTyped();
      return;
    }
    const sectorEl = event.target.closest('[data-sonar-sector]');
    if (sectorEl) {
      const id = sectorEl.dataset.sonarSector;
      sonar.selectedSector = sonar.selectedSector === id ? '' : id;
      renderTyped();
      return;
    }
    const nodeEl = event.target.closest('[data-sonar-node], [data-sonar-card]');
    if (nodeEl) {
      const id = nodeEl.dataset.sonarNode ?? nodeEl.dataset.sonarCard;
      sonar.selectedTaskId = sonar.selectedTaskId === id ? '' : id;
      renderTyped();
    }
  });
  $('agent-sonar')?.addEventListener('input', (event) => {
    const scrubber = event.target.closest('[data-sonar-scrubber]');
    if (!scrubber) return;
    stopSonarPlayback();
    sonar.followLive = false;
    sonar.playheadIndex = Number(scrubber.value) || 0;
    renderTyped();
  });
  $('agent-sonar')?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const nodeEl = event.target.closest('[data-sonar-node]');
    if (!nodeEl) return;
    event.preventDefault();
    const id = nodeEl.dataset.sonarNode;
    sonar.selectedTaskId = sonar.selectedTaskId === id ? '' : id;
    renderTyped();
  });
  $('mission-sonar-report')?.addEventListener('submit', async (event) => {
    const form = event.target.closest('[data-sonar-unlock-form]');
    if (!form || !selected || typeof api.unlockSonarReport !== 'function') return;
    event.preventDefault();
    const token = form.elements.unlockToken?.value?.trim();
    if (!token) return;
    sonarReportState = { ...sonarReportState, unlocking: true, error: '' };
    renderSonarReport();
    try {
      await api.unlockSonarReport(selected.organizationId, selected.runId, token);
      await refreshSonarReport(selected.organizationId, selected.runId);
    } catch (error) {
      sonarReportState = { ...sonarReportState, unlocking: false, error: error.message };
      renderSonarReport();
    }
  });
  $('mission-sonar-report')?.addEventListener('click', async (event) => {
    const checkoutBtn = event.target.closest('[data-sonar-checkout-btn]');
    if (checkoutBtn && selected && sonarReportState.report?.digestSha256) {
      const billingUrl = resolveBillingUrl();
      if (!billingUrl) return;
      sonarReportState = { ...sonarReportState, checkingOut: true, error: '' };
      renderSonarReport();
      try {
        const ret = new URL(window.location.href);
        ret.searchParams.set('sonar_org', selected.organizationId);
        ret.searchParams.set('sonar_run', selected.runId);
        const cancelUrl = ret.toString();
        ret.searchParams.set('sonar_session', '{CHECKOUT_SESSION_ID}');
        const successUrl = ret.toString().replace(encodeURIComponent('{CHECKOUT_SESSION_ID}'), '{CHECKOUT_SESSION_ID}');
        const res = await fetch(`${billingUrl}/v1/checkout`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            org: selected.organizationId,
            run: selected.runId,
            digest: sonarReportState.report.digestSha256,
            successUrl,
            cancelUrl
          })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.checkoutUrl) throw new Error(body.error || `Checkout failed (${res.status})`);
        window.location.assign(body.checkoutUrl);
      } catch (error) {
        sonarReportState = { ...sonarReportState, checkingOut: false, error: error.message };
        renderSonarReport();
      }
      return;
    }
    const btn = event.target.closest('[data-sonar-download-cbom]');
    if (!btn || !sonarReportState.report?.cbom) return;
    const blob = new Blob([JSON.stringify(sonarReportState.report.cbom, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `sonar-cbom-${selected?.runId || 'report'}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  window.addEventListener('online', () => { if (orgId()) void refresh({ keepSelection: true, quiet: true }); });
  window.addEventListener('offline', () => setStream('offline'));

  /** Show one run (a schedule's firing links here), in its organization. */
  async function openRun(organization, runId) {
    if (!discoverOrganizations()) return;
    if (organizations.includes(organization)) $('mission-org').value = organization;
    else { setState(`Run ${runId} is in ${organization}, which this operator cannot read.`, 'error'); return; }
    await refresh({ keepSelection: false, quiet: true });
    if (selected?.runId === runId) return;
    try {
      const run = runs.find((candidate) => candidate.runId === runId) || await api.run(organization, runId);
      await fetchRunDetail(run);
      renderRuns();
      setState(`Showing run ${runId}.`, 'info');
    } catch (error) {
      setState(error.status === 404 ? `Command has no run ${runId} in ${organization}.` : `Command could not open run ${runId}: ${error.message}`, 'error');
    }
  }

  return {
    refresh,
    openRun,
    updateAccess() { discoverOrganizations(); },
    get missionIds() { return [...new Set(runs.map((run) => run.missionId).filter(Boolean))].sort(); },
    get selectedRun() { return selected; }
  };
}
