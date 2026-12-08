// AgentUX Sonar: radial execution radar + sector coverage lattice + deterministic
// cursor replay over typed AUXP execution activity (execution.activity.v1).
// Built strictly from what nodes reported; nothing is inferred from narration.

import {
  activityTypeLabel,
  activityTypeTone,
  buildActivityTree,
  orderedActivityEntries,
  safeArtifactHref
} from './activity.js';

const CX = 280;
const CY = 280;
const INNER_RING = 76;
const OUTER_RING = 204;
const LATTICE_INNER = 226;
const LATTICE_OUTER = 242;

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

function polar(radius, angle) {
  return {
    x: Number((CX + radius * Math.cos(angle)).toFixed(2)),
    y: Number((CY + radius * Math.sin(angle)).toFixed(2))
  };
}

function arcSectorPath(rIn, rOut, startAngle, endAngle) {
  const span = endAngle - startAngle;
  if (span >= Math.PI * 2 - 0.002) {
    const mid = startAngle + Math.PI;
    return `${arcSectorPath(rIn, rOut, startAngle, mid)} ${arcSectorPath(rIn, rOut, mid, endAngle)}`;
  }
  const p1 = polar(rOut, startAngle);
  const p2 = polar(rOut, endAngle);
  const p3 = polar(rIn, endAngle);
  const p4 = polar(rIn, startAngle);
  const large = span > Math.PI ? 1 : 0;
  return [
    `M ${p1.x} ${p1.y}`,
    `A ${rOut} ${rOut} 0 ${large} 1 ${p2.x} ${p2.y}`,
    `L ${p3.x} ${p3.y}`,
    `A ${rIn} ${rIn} 0 ${large} 0 ${p4.x} ${p4.y}`,
    'Z'
  ].join(' ');
}

function taskState(task) {
  const activeArtifacts = [...task.artifacts.values()].filter((a) => !a.removed);
  const hasRunningTool = [...task.tools.values()].some((t) => t.state === 'running');
  if (task.status === 'failed') return 'failed';
  if (activeArtifacts.length > 0) return 'highlight';
  if (task.status === 'running' || task.status === 'pending' || task.status === 'blocked' || hasRunningTool) return 'active';
  return 'done';
}

function maxSubtreeDepth(task, depth = 1) {
  if (!task.children.length) return depth;
  let max = depth;
  for (const child of task.children) {
    max = Math.max(max, maxSubtreeDepth(child, depth + 1));
  }
  return max;
}

/** Slice ordered activity entries up to `playheadCursor`. */
export function sliceEntriesAtCursor(entries = [], playheadCursor = Infinity) {
  const ordered = orderedActivityEntries(entries);
  if (!Number.isFinite(playheadCursor)) return ordered;
  return ordered.filter((entry) => entry.cursor <= playheadCursor);
}

/** Build the radial Sonar model + sector coverage lattice from activity entries. */
export function buildSonarModel(entries = [], { playheadCursor = Infinity, selectedTaskId = '', selectedSector = '' } = {}) {
  const orderedAll = orderedActivityEntries(entries);
  const cursors = [...new Set(orderedAll.map((entry) => entry.cursor))];
  const activeCursor = Number.isFinite(playheadCursor)
    ? playheadCursor
    : (cursors.length ? cursors[cursors.length - 1] : 0);

  const markers = [];
  for (const entry of orderedAll) {
    const type = entry.activity?.type;
    if (type === 'artifact_available' || type === 'task_failed' || type === 'tool_failed') {
      markers.push({
        cursor: entry.cursor,
        kind: type === 'artifact_available' ? 'artifact' : 'error',
        index: Math.max(0, cursors.indexOf(entry.cursor))
      });
    }
  }

  const sliced = sliceEntriesAtCursor(orderedAll, activeCursor);
  const tree = buildActivityTree(sliced);

  const singleCenter = tree.root.children.length === 1 && tree.root.children[0].children.length > 0;
  const centerTask = singleCenter ? tree.root.children[0] : null;
  const sectorRoots = centerTask ? centerTask.children : tree.root.children;

  let maxDepth = 1;
  for (const root of sectorRoots) {
    maxDepth = Math.max(maxDepth, maxSubtreeDepth(root, 1));
  }
  const ringRadius = (depth) => {
    if (depth <= 0) return 0;
    if (maxDepth <= 1) return 140;
    return INNER_RING + ((depth - 1) / (maxDepth - 1)) * (OUTER_RING - INNER_RING);
  };

  const rings = [];
  for (let d = 1; d <= maxDepth; d += 1) {
    rings.push({ depth: d, r: Number(ringRadius(d).toFixed(2)) });
  }

  const nodes = [];
  const nodeById = new Map();
  const taskSector = new Map();
  const sectors = [];
  const edges = [];

  if (centerTask) {
    const centerNode = {
      taskId: centerTask.taskId,
      name: centerTask.name || `Task ${centerTask.taskId}`,
      roleId: centerTask.roleId || '',
      agentId: centerTask.agentId || '',
      status: centerTask.status || 'not reported',
      state: taskState(centerTask),
      depth: 0,
      sectorId: '',
      x: CX,
      y: CY,
      artifactCount: [...centerTask.artifacts.values()].filter((a) => !a.removed).length
    };
    nodes.push(centerNode);
    nodeById.set(centerTask.taskId, centerNode);
  }

  const sectorCount = sectorRoots.length;
  const sectorSpan = sectorCount ? (Math.PI * 2) / sectorCount : Math.PI * 2;
  const pad = sectorCount > 1 ? Math.min(0.05, sectorSpan * 0.08) : 0;

  sectorRoots.forEach((root, index) => {
    const startAngle = -Math.PI / 2 + index * sectorSpan;
    const endAngle = startAngle + sectorSpan;
    const sectorId = root.taskId;
    const sectorTasks = [];

    function place(task, depth, a0, a1, parentId) {
      const mid = (a0 + a1) / 2;
      const r = ringRadius(depth);
      const pos = polar(r, mid);
      const state = taskState(task);
      const node = {
        taskId: task.taskId,
        name: task.name || `Task ${task.taskId}`,
        roleId: task.roleId || '',
        agentId: task.agentId || '',
        status: task.status || 'not reported',
        state,
        depth,
        sectorId,
        x: pos.x,
        y: pos.y,
        artifactCount: [...task.artifacts.values()].filter((a) => !a.removed).length
      };
      nodes.push(node);
      nodeById.set(task.taskId, node);
      taskSector.set(task.taskId, sectorId);
      sectorTasks.push(node);

      const parentPos = parentId && nodeById.get(parentId) ? nodeById.get(parentId) : { x: CX, y: CY };
      edges.push({
        fromId: parentId || 'hub',
        toId: task.taskId,
        sectorId,
        x1: parentPos.x,
        y1: parentPos.y,
        x2: pos.x,
        y2: pos.y,
        state
      });

      const count = task.children.length;
      if (count) {
        const subSpan = (a1 - a0) / count;
        task.children.forEach((child, ci) => {
          place(child, depth + 1, a0 + ci * subSpan, a0 + (ci + 1) * subSpan, task.taskId);
        });
      }
    }

    place(root, 1, startAngle + pad, endAngle - pad, centerTask ? centerTask.taskId : '');

    const cellCount = sectorTasks.length;
    const innerSpan = (endAngle - startAngle) - pad * 2;
    const cellGap = cellCount > 1 ? Math.min(0.015, innerSpan / (cellCount * 8)) : 0;
    const cellSpan = cellCount ? innerSpan / cellCount : innerSpan;
    const cells = sectorTasks.map((t, ci) => {
      const c0 = startAngle + pad + ci * cellSpan + cellGap / 2;
      const c1 = startAngle + pad + (ci + 1) * cellSpan - cellGap / 2;
      const cellState = (t.state === 'failed' || t.state === 'highlight') ? 'alert'
        : (t.state === 'active' ? 'active' : 'ok');
      return {
        taskId: t.taskId,
        state: cellState,
        path: arcSectorPath(LATTICE_INNER, LATTICE_OUTER, c0, Math.max(c0 + 0.005, c1))
      };
    });

    const labelPos = polar(LATTICE_OUTER + 16, (startAngle + endAngle) / 2);
    sectors.push({
      id: sectorId,
      label: root.roleId || root.name || root.taskId,
      startAngle,
      endAngle,
      rayEnd: polar(LATTICE_OUTER, startAngle),
      labelPos,
      total: sectorTasks.length,
      done: sectorTasks.filter((t) => t.state === 'done' || t.state === 'highlight').length,
      running: sectorTasks.filter((t) => t.state === 'active').length,
      alerts: sectorTasks.filter((t) => t.state === 'failed' || t.state === 'highlight').length,
      cells
    });
  });

  const selectedChain = new Set();
  for (let cur = selectedTaskId ? tree.tasks.get(selectedTaskId) : null; cur; cur = cur.parentTaskId ? tree.tasks.get(cur.parentTaskId) : null) {
    if (selectedChain.has(cur.taskId)) break;
    selectedChain.add(cur.taskId);
  }
  for (const edge of edges) {
    edge.selected = selectedChain.has(edge.toId);
  }

  const allHighlights = [];
  for (let i = sliced.length - 1; i >= 0; i -= 1) {
    const entry = sliced[i];
    const act = entry.activity;
    const tId = act.taskId || '';
    const sectorId = taskSector.get(tId) || '';
    if (act.type === 'artifact_available') {
      const holder = tId ? tree.tasks.get(tId) : tree.root;
      for (const art of act.artifacts || []) {
        const stored = holder?.artifacts.get(art.artifactId);
        if (stored?.removed) continue;
        allHighlights.push({
          id: art.artifactId,
          taskId: tId,
          sectorId,
          kind: 'artifact',
          title: art.artifactId,
          meta: `${art.mediaType || 'artifact'} · ${formatSize(art.byteLength)}`,
          href: safeArtifactHref(art.uri),
          agentId: act.agentId || '',
          roleId: act.roleId || '',
          occurredAt: entry.occurredAt || '',
          cursor: entry.cursor
        });
      }
    } else if (act.type === 'task_failed' || act.type === 'tool_failed') {
      const task = tId ? tree.tasks.get(tId) : null;
      allHighlights.push({
        id: `${entry.cursor}:${act.activityId}`,
        taskId: tId,
        sectorId,
        kind: 'error',
        title: act.toolName ? `${act.toolName} failed` : (task?.name || 'Task failed'),
        meta: act.summary || 'Execution failed',
        href: '',
        agentId: act.agentId || '',
        roleId: act.roleId || '',
        occurredAt: entry.occurredAt || '',
        cursor: entry.cursor
      });
    }
  }

  const highlights = selectedSector
    ? allHighlights.filter((h) => h.sectorId === selectedSector)
    : allHighlights;

  const recentLog = sliced.slice(-6).reverse().map((entry) => ({
    cursor: entry.cursor,
    occurredAt: entry.occurredAt || '',
    typeLabel: activityTypeLabel(entry.activity.type),
    tone: activityTypeTone(entry.activity.type),
    summary: entry.activity.summary || entry.activity.taskName || entry.activity.toolName || '',
    agentId: entry.activity.agentId || '',
    taskId: entry.activity.taskId || ''
  }));

  const roleMap = new Map();
  for (const node of nodes) {
    const key = node.roleId || 'unassigned';
    roleMap.set(key, (roleMap.get(key) || 0) + 1);
  }
  const roles = [...roleMap.entries()]
    .map(([role, count]) => ({ role, count }))
    .sort((a, b) => b.count - a.count || a.role.localeCompare(b.role));

  const visibleNodes = selectedSector
    ? nodes.filter((n) => n.sectorId === selectedSector || n.depth === 0)
    : nodes;

  const counts = {
    running: nodes.filter((n) => n.state === 'active').length,
    done: nodes.filter((n) => n.state === 'done' || n.state === 'highlight').length,
    failed: nodes.filter((n) => n.state === 'failed').length,
    highlights: allHighlights.length,
    totalTasks: nodes.length,
    totalEvents: orderedAll.length,
    shownEvents: sliced.length
  };

  return {
    cursors,
    activeCursor,
    markers,
    rings,
    sectors,
    nodes,
    visibleNodes,
    edges,
    highlights,
    recentLog,
    roles,
    counts,
    unknownCount: tree.unknown.length,
    hasCenterTask: Boolean(centerTask)
  };
}

function renderDiamond(x, y, r) {
  return `${x},${y - r} ${x + r},${y} ${x},${y + r} ${x - r},${y}`;
}

/** Render the complete AgentUX Sonar view as sanitized HTML + inline SVG. */
export function renderSonarView(model, state = {}) {
  const {
    playing = false,
    speed = 10,
    followLive = true,
    selectedTaskId = '',
    selectedSector = '',
    tab = 'highlights'
  } = state;

  const totalCursors = model.cursors.length;
  const maxIdx = Math.max(0, totalCursors - 1);
  const currentIdx = totalCursors ? Math.max(0, model.cursors.indexOf(model.activeCursor)) : 0;

  const tickHtml = maxIdx > 0
    ? model.markers.map((m) => {
      const pct = ((m.index / maxIdx) * 100).toFixed(2);
      return `<span class="sonar-tick sonar-tick-${esc(m.kind)}" style="left:${pct}%" title="Cursor ${esc(m.cursor)}"></span>`;
    }).join('')
    : '';

  const speeds = [1, 10, 100];
  const speedButtons = speeds.map((s) => {
    const active = !followLive && speed === s ? 'true' : 'false';
    return `<button type="button" class="sonar-speed-btn" data-sonar-speed="${s}" aria-pressed="${active}">${s}x</button>`;
  }).join('') + `<button type="button" class="sonar-speed-btn" data-sonar-action="live" aria-pressed="${followLive ? 'true' : 'false'}">Live</button>`;

  const sweepActive = playing || model.counts.running > 0;
  const sweepSvg = sweepActive
    ? `<g class="sonar-sweep"><path d="M ${CX} ${CY} L ${CX} ${CY - LATTICE_INNER} A ${LATTICE_INNER} ${LATTICE_INNER} 0 0 1 ${polar(LATTICE_INNER, -Math.PI / 2 + 0.55).x} ${polar(LATTICE_INNER, -Math.PI / 2 + 0.55).y} Z" fill="url(#sonar-sweep-grad)" /></g>`
    : '';

  const ringsSvg = [
    ...model.rings.map((ring) => `<circle class="sonar-ring" cx="${CX}" cy="${CY}" r="${ring.r}" />`),
    `<circle class="sonar-ring sonar-ring-outer" cx="${CX}" cy="${CY}" r="${LATTICE_INNER}" />`
  ].join('');

  const raysSvg = model.sectors.length > 1
    ? model.sectors.map((s) => `<line class="sonar-ray" x1="${CX}" y1="${CY}" x2="${s.rayEnd.x}" y2="${s.rayEnd.y}" />`).join('')
    : '';

  const latticeSvg = model.sectors.map((s) => {
    const isDimmed = selectedSector && selectedSector !== s.id;
    const cells = s.cells.map((c) => `<path class="sonar-sector-cell sonar-cell-${esc(c.state)}${isDimmed ? ' is-dim' : ''}" d="${c.path}" data-sonar-sector="${esc(s.id)}"><title>${esc(s.label)}</title></path>`).join('');
    const labelText = s.label.length > 16 ? `${s.label.slice(0, 15)}…` : s.label;
    const anchor = s.labelPos.x < CX - 20 ? 'end' : (s.labelPos.x > CX + 20 ? 'start' : 'middle');
    return `<g class="sonar-sector-group">${cells}<text class="sonar-sector-label${selectedSector === s.id ? ' is-selected' : ''}" x="${s.labelPos.x}" y="${s.labelPos.y}" text-anchor="${anchor}" data-sonar-sector="${esc(s.id)}">${esc(labelText)}</text></g>`;
  }).join('');

  const edgesSvg = model.edges.map((e) => {
    const dim = selectedSector && e.sectorId !== selectedSector ? ' is-dim' : '';
    const sel = e.selected ? ' is-selected' : '';
    return `<line class="sonar-edge sonar-edge-${esc(e.state)}${dim}${sel}" x1="${e.x1}" y1="${e.y1}" x2="${e.x2}" y2="${e.y2}" />`;
  }).join('');

  const nodesSvg = model.nodes.map((n) => {
    const dim = selectedSector && n.depth > 0 && n.sectorId !== selectedSector ? ' is-dim' : '';
    const sel = selectedTaskId === n.taskId ? ' is-selected' : '';
    const cls = `sonar-node sonar-node-${esc(n.state)}${dim}${sel}`;
    const label = `${n.name} (${n.status})`;
    const ping = (n.state === 'highlight' || n.state === 'failed' || selectedTaskId === n.taskId)
      ? `<circle class="sonar-ping sonar-ping-${esc(n.state)}" cx="${n.x}" cy="${n.y}" r="10" />`
      : '';
    if (n.state === 'highlight' || n.state === 'failed') {
      const r = n.depth === 0 ? 8 : 6.5;
      return `<g class="${cls}" data-sonar-node="${esc(n.taskId)}" tabindex="0" role="button" aria-label="${esc(label)}">${ping}<polygon points="${renderDiamond(n.x, n.y, r)}" /><title>${esc(label)}</title></g>`;
    }
    const r = n.depth === 0 ? 7 : (n.state === 'active' ? 5.2 : 4);
    return `<g class="${cls}" data-sonar-node="${esc(n.taskId)}" tabindex="0" role="button" aria-label="${esc(label)}">${ping}<circle cx="${n.x}" cy="${n.y}" r="${r}" /><title>${esc(label)}</title></g>`;
  }).join('');

  const hubSvg = !model.hasCenterTask
    ? `<circle class="sonar-hub" cx="${CX}" cy="${CY}" r="6" />`
    : '';

  const legendHtml = model.roles.map((r) => `<span class="sonar-role-chip"><strong>${esc(r.role)}</strong> <small>${r.count}</small></span>`).join('');

  const sectorFilterHtml = selectedSector
    ? `<div class="sonar-filter-pill"><span>Sector: <strong>${esc(model.sectors.find((s) => s.id === selectedSector)?.label || selectedSector)}</strong></span><button type="button" data-sonar-action="clear-sector">Clear</button></div>`
    : '';

  const logHtml = model.recentLog.length
    ? `<ul class="sonar-log">${model.recentLog.map((item) => `<li class="sonar-log-${esc(item.tone)}"><span class="sonar-log-cur">#${esc(item.cursor)}</span> <strong>${esc(item.typeLabel)}</strong> <span>${esc(item.summary || item.agentId)}</span></li>`).join('')}</ul>`
    : '<p class="subtle">No activity events at this cursor.</p>';

  let tabBodyHtml = '';
  if (tab === 'tasks') {
    const tasks = model.visibleNodes;
    tabBodyHtml = tasks.length
      ? `<ul class="sonar-cards">${tasks.map((n) => `<li class="sonar-card sonar-card-${esc(n.state)}${selectedTaskId === n.taskId ? ' is-selected' : ''}" data-sonar-card="${esc(n.taskId)}"><div class="sonar-card-head"><strong>${esc(n.name)}</strong><span class="activity-chip chip-${esc(n.state === 'done' ? 'completed' : (n.state === 'active' ? 'running' : n.state))}">${esc(n.status)}</span></div><small>${esc([n.roleId, n.agentId].filter(Boolean).join(' · ') || 'No agent reported')}</small></li>`).join('')}</ul>`
      : '<p class="subtle">No tasks reported at this cursor.</p>';
  } else if (tab === 'sectors') {
    tabBodyHtml = model.sectors.length
      ? `<ul class="sonar-cards">${model.sectors.map((s) => `<li class="sonar-card${selectedSector === s.id ? ' is-selected' : ''}" data-sonar-sector="${esc(s.id)}"><div class="sonar-card-head"><strong>${esc(s.label)}</strong><small>${s.done}/${s.total} done</small></div><small>${s.running} running · ${s.alerts} highlights/alerts</small></li>`).join('')}</ul>`
      : '<p class="subtle">No sectors reported yet.</p>';
  } else {
    tabBodyHtml = model.highlights.length
      ? `<ul class="sonar-cards">${model.highlights.map((h) => {
        const title = h.href
          ? `<a href="${esc(h.href)}" target="_blank" rel="noopener noreferrer">${esc(h.title)}</a>`
          : `<strong>${esc(h.title)}</strong>`;
        return `<li class="sonar-card sonar-card-${esc(h.kind)}${selectedTaskId && selectedTaskId === h.taskId ? ' is-selected' : ''}" data-sonar-card="${esc(h.taskId)}"><div class="sonar-card-head">${title}<span class="sonar-card-badge">${esc(h.kind === 'error' ? 'alert' : 'artifact')}</span></div><small>${esc(h.meta)}</small><small>${esc([h.roleId, h.agentId, h.cursor ? `cursor ${h.cursor}` : ''].filter(Boolean).join(' · '))}</small></li>`;
      }).join('')}</ul>`
      : '<p class="subtle">No artifacts or alerts reported up to this cursor.</p>';
  }

  return `
    <div class="sonar-bar">
      <div class="sonar-transport">
        <button type="button" class="sonar-play-btn" data-sonar-action="toggle-play" aria-label="${playing ? 'Pause replay' : 'Play replay'}">${playing ? 'Pause' : 'Play'}</button>
        <div class="sonar-speeds" role="group" aria-label="Replay speed">${speedButtons}</div>
      </div>
      <div class="sonar-scrubber-wrap">
        <div class="sonar-ticks" aria-hidden="true">${tickHtml}</div>
        <input type="range" class="sonar-scrubber" data-sonar-scrubber min="0" max="${maxIdx}" value="${currentIdx}" aria-label="Replay cursor" ${maxIdx === 0 ? 'disabled' : ''}>
      </div>
      <div class="sonar-telemetry">
        <span><strong>${model.counts.running}</strong> running</span>
        <span><strong>${model.counts.done}</strong> done</span>
        <span><strong>${model.counts.highlights}</strong> signals</span>
        <span class="subtle">${model.counts.shownEvents}/${model.counts.totalEvents} events</span>
      </div>
    </div>
    <div class="sonar-layout">
      <div class="sonar-stage">
        <svg class="sonar-svg" viewBox="0 0 560 560" role="group" aria-label="AgentUX Sonar execution radar">
          <defs>
            <radialGradient id="sonar-sweep-grad" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stop-color="#c6f36b" stop-opacity="0.22" />
              <stop offset="100%" stop-color="#c6f36b" stop-opacity="0.02" />
            </radialGradient>
          </defs>
          ${ringsSvg}
          ${raysSvg}
          ${sweepSvg}
          ${latticeSvg}
          ${edgesSvg}
          ${hubSvg}
          ${nodesSvg}
        </svg>
        <div class="sonar-legend">${legendHtml}</div>
      </div>
      <div class="sonar-inspector">
        <div class="sonar-tabs" role="tablist">
          <button type="button" role="tab" data-sonar-tab="highlights" aria-selected="${tab === 'highlights' ? 'true' : 'false'}">Signals (${model.highlights.length})</button>
          <button type="button" role="tab" data-sonar-tab="tasks" aria-selected="${tab === 'tasks' ? 'true' : 'false'}">Tasks (${model.visibleNodes.length})</button>
          <button type="button" role="tab" data-sonar-tab="sectors" aria-selected="${tab === 'sectors' ? 'true' : 'false'}">Sectors (${model.sectors.length})</button>
        </div>
        ${sectorFilterHtml}
        ${logHtml}
        ${tabBodyHtml}
      </div>
    </div>
  `;
}
