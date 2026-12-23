// Guided mission intake (agentux-apps#20, ADR 0028 in agentux): an operator
// describes an outcome, picks one of the organization's defined missions,
// fills in what a run takes, reviews a plain-language proposal and only
// then starts it. No model reads the goal: matching is by words.

/** The newest published definition version, or null. */
export function newestPublished(definitions) {
  return (definitions || [])
    .filter((d) => d.status === 'published')
    .map((d) => d.definition_version)
    .sort((a, b) => b - a)[0] ?? null;
}

const words = (text) => String(text ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9]{3,}/g) || [];
const humanize = (id) => String(id ?? '').replace(/[-_.]+/g, ' ');

/**
 * The organization's missions as an operator reads them, the ones whose
 * name, area or success criteria share words with `goal` first. A mission
 * without a workflow is listed as not startable.
 */
export function missionChoices(document, goal = '') {
  const areas = new Map((document?.areas || []).map((a) => [a.id, a.name || humanize(a.id)]));
  const workflows = new Set((document?.workflows || []).map((w) => w.mission_id));
  const wanted = new Set(words(goal));
  return (document?.missions || [])
    .map((mission) => {
      const name = mission.name || humanize(mission.id);
      const area = areas.get(mission.area_id) || '';
      const criteria = (mission.success_criteria || []).map(humanize);
      const text = new Set(words([name, mission.id, area, ...criteria].join(' ')));
      const matches = [...wanted].filter((w) => text.has(w)).length;
      return { id: mission.id, name, area, criteria, matches, startable: workflows.has(mission.id) };
    })
    .sort((a, b) => Number(b.startable) - Number(a.startable) || b.matches - a.matches || a.name.localeCompare(b.name));
}

/** Seconds a node stays online after it was last heard (Command's presence window). */
export const ONLINE_SECONDS = 90;

/**
 * Command's placement rules, previewed from what nodes last reported: each
 * node of the organization, whether it could take the run and why not, and
 * the one Command would pick. Command still decides.
 */
export function placementPreview(nodes, organizationId, harnesses = [], { now = Date.now(), nodeId = '' } = {}) {
  const rows = (nodes || [])
    .filter((n) => n.organizationId === organizationId)
    .map((node) => {
      const seen = Date.parse(node.lastSeenAt || '');
      const reasons = [];
      if (!seen || now - seen > ONLINE_SECONDS * 1000) reasons.push('offline');
      else if (!node.connected) reasons.push('online but its command connection is closed');
      if (node.status === 'draining') reasons.push('draining: it takes no new work');
      if (node.status === 'error') reasons.push('reports an error');
      for (const id of harnesses) {
        const h = Array.isArray(node.harnesses) ? node.harnesses.find((x) => x.id === id) : null;
        if (!h) reasons.push(`does not report ${id}`);
        else if (h.installed !== true) reasons.push(`does not have ${id} installed`);
        else if (h.signedIn === false) reasons.push(`is signed out of ${id}`);
      }
      return { nodeId: node.nodeId, eligible: reasons.length === 0, reasons, activeRuns: Number(node.capacity?.activeRuns) || 0 };
    })
    .sort((a, b) => Number(b.eligible) - Number(a.eligible) || a.activeRuns - b.activeRuns || a.nodeId.localeCompare(b.nodeId));
  const target = nodeId
    ? rows.find((r) => r.nodeId === nodeId && r.eligible)?.nodeId ?? null
    : rows.find((r) => r.eligible)?.nodeId ?? null;
  return { rows, target, chosenByOperator: Boolean(nodeId) };
}

/** A workflow step in plain words. */
export function stepText(step, document) {
  if (step.kind === 'agent') {
    const role = (document?.roles || []).find((r) => r.id === step.role_id);
    return `An agent working as ${role?.name || humanize(step.role_id) || 'the assigned role'} does this part on the node.`;
  }
  if (step.kind === 'gate') {
    const gate = (document?.gates || []).find((g) => g.id === step.gate_id);
    const who = (gate?.required_permissions || []).includes('approval.decide') || !gate?.required_permissions?.length
      ? 'someone allowed to decide approvals'
      : `someone with ${gate.required_permissions.join(', ')}`;
    return gate?.policy === 'human-required'
      ? `The run stops until a person (${who}) approves it. Rejecting it ends the run.`
      : `The run stops until ${who} approves it.`;
  }
  if (step.kind === 'action') return 'Recorded as done: Command does not carry this out by itself.';
  return `A ${humanize(step.kind)} step.`;
}

/**
 * Everything the operator confirms before a run starts. `problems` lists
 * what stops it (while it has any, nothing may be submitted); `warnings`,
 * what would make the started run wait.
 */
export function proposal({ document, missionId, input = {}, nodes = [], organizationId, grants = [], now = Date.now() }) {
  const problems = [];
  const mission = (document?.missions || []).find((m) => m.id === missionId);
  const workflow = (document?.workflows || []).find((w) => w.mission_id === missionId);
  if (!document) problems.push('This organization has no published definition, so there are no missions to start yet.');
  else if (!mission) problems.push('Choose one of the organization\'s missions.');
  else if (!workflow?.steps?.length) problems.push('This mission has no workflow to follow. An organization editor can add one.');
  if (!String(input.prompt || '').trim()) problems.push('Say what should be done.');
  if (!String(input.repository || '').trim()) problems.push('Say which repository the work is in.');
  const canStart = grants.includes('node.command');
  if (!canStart) problems.push('You may look but not start missions here: that takes node.command in this organization.');

  const harnesses = mission?.node_requirements?.harnesses || [];
  const placement = placementPreview(nodes, organizationId, harnesses, { now, nodeId: input.nodeId || '' });
  // A run no node can take yet still starts: Command keeps it and retries.
  const warnings = placement.target ? [] : [input.nodeId
    ? `The chosen node ${input.nodeId} cannot take it now; the run will wait for it.`
    : 'No node can take it now; the run will wait until one can.'];
  const steps = (workflow?.steps || []).map((s) => ({ id: s.id, kind: s.kind, text: stepText(s, document) }));
  const gates = steps.filter((s) => s.kind === 'gate');
  return {
    mission: mission ? { id: mission.id, name: mission.name || humanize(mission.id), criteria: (mission.success_criteria || []).map(humanize) } : null,
    steps,
    approvals: gates.length,
    harnesses,
    placement,
    access: [
      { capability: 'node.command', has: canStart, why: 'to start the mission' },
      ...(gates.length ? [{ capability: 'approval.decide', has: grants.includes('approval.decide'), why: 'for whoever approves at its gates (not necessarily you)' }] : [])
    ],
    problems,
    warnings,
    ready: problems.length === 0
  };
}

/** The body Command's POST /runs takes, from the form. */
export function runInput({ missionId, repository, prompt, title, nodeId }) {
  return {
    missionId,
    repository: String(repository || '').trim(),
    prompt: String(prompt || '').trim(),
    ...(String(title || '').trim() ? { title: String(title).trim() } : {}),
    ...(nodeId ? { nodeId } : {})
  };
}

/** What a refused draft means, for someone who is not a developer. */
export function draftError(error) {
  if (error?.status === 403) return 'You are not allowed to draft missions in this organization. You can still fill the form below.';
  if (error?.status === 429) return 'Too many drafting requests right now. Wait a moment, or fill the form below.';
  if (error?.status === 503) return `${error.message || 'No designated drafting node is available right now.'} You can still fill the form below.`;
  if (error?.status === 504) return 'The drafting agent timed out. You can still fill the form below.';
  return `Drafting is not available right now (${error?.message || 'request failed'}). You can still fill the form below.`;
}

/** Validates an agent draft against the organization's startable missions. */
export function applyDraft(result, definition) {
  if (!result || result.status !== 'drafted' || !result.draft) {
    return {
      applied: false,
      nodeId: result?.nodeId || '',
      fields: [],
      reason: result?.reason || 'No defined mission fits this goal.',
      notice: result?.reason || 'No defined mission fits this goal.'
    };
  }
  const missionId = String(result.draft.missionId || '');
  const hasMission = (definition?.missions || []).some((m) => m.id === missionId);
  const hasWorkflow = (definition?.workflows || []).some((w) => w.mission_id === missionId && w.steps?.length);
  if (!hasMission || !hasWorkflow) {
    return {
      applied: false,
      nodeId: result.nodeId || '',
      fields: [],
      reason: `The drafting agent suggested "${missionId}", which is not a startable mission in this organization.`,
      notice: `The drafting agent suggested "${missionId}", which is not a startable mission. Choose a mission manually below.`
    };
  }
  const fields = ['missionId'];
  const prompt = String(result.draft.prompt || '').trim();
  if (prompt) fields.push('prompt');
  const repository = String(result.draft.repository || '').trim();
  if (repository) fields.push('repository');
  const title = String(result.draft.title || '').trim();
  if (title) fields.push('title');
  const nodeIdSuggestion = String(result.draft.nodeId || '').trim();
  if (nodeIdSuggestion) fields.push('nodeId');
  return {
    applied: true,
    nodeId: result.nodeId || '',
    fields,
    missionId,
    prompt,
    repository,
    title,
    nodeIdSuggestion,
    notice: `Drafted by ${result.nodeId || 'a designated node'}. Review and edit the fields below before starting.`
  };
}

/** What a refused start means, for someone who is not a developer. */
export function startError(error) {
  if (error.status === 403) return 'Command refused: you are not allowed to start missions in this organization. Ask an administrator for node.command.';
  if (error.status === 422) return `Command could not start it: ${error.message}. Nothing was started; change the request and try again.`;
  if (error.status === 401) return 'Your session ended. Sign in again; nothing was started.';
  return `Command is not answering (${error.message}). Nothing was started; try again in a moment.`;
}

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Attach the intake dialog to the console. */
export function mountIntake({ api, config = {}, getNodes, getGrants, onStarted = () => {}, log = () => {} }) {
  const $ = (id) => document.getElementById(id);
  const demo = api.mode === 'fixture';
  const grantsOf = (org) => demo ? ['organization.read', 'node.command', 'approval.decide'] : (getGrants()[org] || getGrants()['*'] || []);
  let definition = null;
  let current = null;
  let draftedBy = '';
  const draftedFields = new Set();

  function organizations() {
    const fromConfig = [config.organizationId, ...(config.organizationIds || [])].filter(Boolean);
    const fromGrants = Object.keys(getGrants()).filter((id) => id !== '*');
    const fromNodes = getNodes().map((n) => n.organizationId).filter(Boolean);
    return [...new Set([...fromConfig, ...fromGrants, ...fromNodes])].filter((id) => grantsOf(id).includes('organization.read')).sort();
  }

  const form = () => Object.fromEntries(new FormData($('intake-form')).entries());
  const org = () => $('intake-org').value;

  function setStep(step) {
    for (const id of ['intake-step-goal', 'intake-step-details', 'intake-step-review']) $(id).hidden = id !== step;
    $(step).querySelector('h3')?.focus();
  }

  function draftStatus(text) {
    const el = $('intake-draft-status');
    if (!el) return;
    el.textContent = text;
    el.hidden = !text;
  }

  function updateDraftMarkers() {
    const controls = {
      prompt: $('intake-prompt'),
      repository: $('intake-repository'),
      title: $('intake-title-input'),
      nodeId: $('intake-node')
    };
    for (const [field, el] of Object.entries(controls)) {
      if (!el) continue;
      const marked = draftedFields.has(field);
      el.classList.toggle('intake-agent-filled', marked);
      const label = document.querySelector(`label[for="${el.id}"]`);
      const existing = label?.querySelector('.intake-agent-tag');
      if (marked && label && !existing) {
        const tag = document.createElement('span');
        tag.className = 'intake-agent-tag';
        tag.textContent = `(drafted by ${draftedBy || 'agent'})`;
        label.appendChild(tag);
      } else if (!marked && existing) {
        existing.remove();
      }
    }
  }

  function clearDraftMarkers() {
    draftedBy = '';
    draftedFields.clear();
    updateDraftMarkers();
    draftStatus('');
  }

  function message(text, kind = 'info') {
    $('intake-message').textContent = text;
    $('intake-message').hidden = !text;
    $('intake-message').className = `mission-state state-${kind}`;
    $('intake-message').setAttribute('role', kind === 'error' ? 'alert' : 'status');
  }

  async function load() {
    definition = null;
    try {
      const version = newestPublished(await api.definitions(org()));
      if (version !== null) definition = (await api.definition(org(), version)).document;
      message(definition ? '' : 'This organization has nothing published yet, so there are no missions to start.', definition ? 'info' : 'error');
    } catch (error) {
      message(`The organization's missions could not be loaded: ${error.message}`, 'error');
    }
    renderChoices();
  }

  function renderChoices() {
    const choices = missionChoices(definition, $('intake-goal').value);
    const selected = form().missionId;
    $('intake-missions').innerHTML = choices.map((c) => `<label class="intake-choice${c.startable ? '' : ' unavailable'}">
        <input type="radio" name="missionId" value="${esc(c.id)}" ${c.startable ? '' : 'disabled'} ${selected === c.id ? 'checked' : ''} />
        <span><strong>${esc(c.name)}</strong>${c.area ? ` <small>${esc(c.area)}</small>` : ''}
        ${c.criteria.length ? `<small>Done when: ${esc(c.criteria.join(', '))}</small>` : ''}
        ${c.startable ? (c.matches ? '<small class="intake-match">matches your words</small>' : '') : '<small>cannot be started: it has no workflow</small>'}</span>
      </label>`).join('') || '<p class="subtle">No missions are defined.</p>';
    $('intake-none').hidden = !definition;
  }

  function renderNodes() {
    const nodes = getNodes().filter((n) => n.organizationId === org());
    $('intake-node').innerHTML = '<option value="">Let Command choose the best node</option>'
      + nodes.map((n) => `<option value="${esc(n.nodeId)}">${esc(n.nodeId)}</option>`).join('');
  }

  function renderReview() {
    const input = form();
    current = proposal({ document: definition, missionId: input.missionId, input, nodes: getNodes(), organizationId: org(), grants: grantsOf(org()) });
    const p = current;
    const placement = p.placement;
    $('intake-review').innerHTML = `
      <h4>What will happen</h4>
      <p><strong>${esc(p.mission?.name || 'No mission chosen')}</strong>${input.title ? `: ${esc(input.title)}` : ''}</p>
      <p class="intake-quote">${esc(input.prompt)}</p>
      <p>In <code>${esc(input.repository)}</code>${p.mission?.criteria.length ? `. It is done when: ${esc(p.mission.criteria.join(', '))}.` : '.'}</p>
      <ol class="intake-steps">${p.steps.map((s) => `<li><strong>${esc(humanize(s.id))}</strong> ${esc(s.text)}</li>`).join('')}</ol>
      ${p.approvals ? `<p>It stops ${p.approvals === 1 ? 'once' : `${p.approvals} times`} for a person's approval, which you follow in the Missions timeline.</p>` : '<p>It does not stop for approvals.</p>'}
      <h4>Where it runs</h4>
      <p>${placement.target ? `${placement.chosenByOperator ? 'On the node you chose' : 'Command would choose'} <strong>${esc(placement.target)}</strong>.` : 'No node can take it right now.'}
        ${p.harnesses.length ? ` It needs ${esc(p.harnesses.join(', '))}.` : ''} Command decides when it starts; this is a preview from what nodes last reported. A node may also ask someone there to confirm.</p>
      <ul class="intake-nodes">${placement.rows.map((r) => `<li class="${r.eligible ? 'ok' : 'off'}"><strong>${esc(r.nodeId)}</strong> ${r.eligible ? `can take it (${r.activeRuns} running)` : esc(r.reasons.join('; '))}</li>`).join('') || '<li>This organization has no nodes.</li>'}</ul>
      <h4>Access it takes</h4>
      <ul>${p.access.map((a) => `<li>${a.has ? 'You have' : 'You do not have'} <code>${esc(a.capability)}</code>, ${esc(a.why)}</li>`).join('')}</ul>
      ${p.warnings.length ? `<p class="inline-warning">${esc(p.warnings.join(' '))}</p>` : ''}
      ${p.problems.length ? `<h4>Before it can start</h4><ul class="intake-problems">${p.problems.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}`;
    $('intake-start').disabled = !p.ready;
  }

  async function open() {
    const list = organizations();
    $('intake-org').innerHTML = list.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join('');
    $('intake-org').disabled = list.length < 2;
    $('intake').hidden = false;
    $('intake-form').reset();
    clearDraftMarkers();
    setStep('intake-step-goal');
    if (!list.length) { message('No organization you may read. Ask an administrator for organization.read.', 'error'); return; }
    renderNodes();
    await load();
  }

  $('intake-open').addEventListener('click', () => void open());
  $('intake-close').addEventListener('click', () => { $('intake').hidden = true; });
  $('intake-org').addEventListener('change', () => { renderNodes(); void load(); });
  $('intake-goal').addEventListener('input', renderChoices);
  for (const [field, id] of [['prompt', 'intake-prompt'], ['repository', 'intake-repository'], ['title', 'intake-title-input'], ['nodeId', 'intake-node']]) {
    $(id)?.addEventListener('input', () => {
      if (draftedFields.delete(field)) updateDraftMarkers();
    });
    $(id)?.addEventListener('change', () => {
      if (draftedFields.delete(field)) updateDraftMarkers();
    });
  }
  $('intake-draft')?.addEventListener('click', async () => {
    const goal = $('intake-goal').value.trim();
    if (!goal) {
      draftStatus('Describe what you want done before asking an agent to draft.');
      return;
    }
    const button = $('intake-draft');
    button.disabled = true;
    draftStatus('Asking a designated node to draft…');
    try {
      const result = await api.draftIntake(org(), goal);
      const applied = applyDraft(result, definition);
      if (!applied.applied) {
        draftStatus(applied.notice);
        return;
      }
      renderChoices();
      const radio = [...document.querySelectorAll('input[name="missionId"]')].find((el) => el.value === applied.missionId);
      if (radio) radio.checked = true;
      if (applied.prompt) $('intake-prompt').value = applied.prompt;
      if (applied.repository) $('intake-repository').value = applied.repository;
      if (applied.title) $('intake-title-input').value = applied.title;
      if (applied.nodeIdSuggestion) {
        const option = [...$('intake-node').options].find((o) => o.value === applied.nodeIdSuggestion);
        if (option) $('intake-node').value = applied.nodeIdSuggestion;
      }
      draftedBy = applied.nodeId || 'agent';
      draftedFields.clear();
      for (const f of applied.fields) draftedFields.add(f);
      updateDraftMarkers();
      draftStatus(applied.notice);
      message(applied.notice, 'info');
      setStep('intake-step-details');
    } catch (error) {
      draftStatus(draftError(error));
    } finally {
      button.disabled = false;
    }
  });
  $('intake-to-details').addEventListener('click', () => {
    if (!form().missionId) { message('Choose the mission that fits, or ask an organization editor to add one.', 'error'); return; }
    if (!$('intake-prompt').value) $('intake-prompt').value = $('intake-goal').value;
    message('');
    setStep('intake-step-details');
  });
  $('intake-back-goal').addEventListener('click', () => setStep('intake-step-goal'));
  $('intake-to-review').addEventListener('click', () => { message(''); renderReview(); setStep('intake-step-review'); });
  $('intake-back-details').addEventListener('click', () => setStep('intake-step-details'));
  $('intake-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    renderReview();
    if (!current?.ready) { message('It cannot start yet: see "Before it can start".', 'error'); return; }
    $('intake-start').disabled = true;
    try {
      const run = await api.startRun(org(), runInput(form()));
      log(`${org()}: started ${current.mission.name} (${run.runId})`);
      $('intake').hidden = true;
      onStarted(org(), run.runId);
    } catch (error) {
      message(startError(error), 'error');
      $('intake-start').disabled = false;
    }
  });

  return { open };
}
