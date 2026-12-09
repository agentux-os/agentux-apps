# AgentUX Apps

<p align="center">
  <a href="https://agentuxos.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/agentux-os/agentux/main/brand/svg/lockup-dark.svg">
      <img alt="AgentUX" src="https://raw.githubusercontent.com/agentux-os/agentux/main/brand/svg/lockup-light.svg" width="320">
    </picture>
  </a>
</p>

<p>
  <a href="https://github.com/agentux-os/agentux-apps/commits/main"><img alt="Last commit" src="https://img.shields.io/github/last-commit/agentux-os/agentux-apps?label=updated&labelColor=0b0d10&color=4f7d0b"></a>
  <a href="https://github.com/agentux-os/agentux-apps"><img alt="Top language" src="https://img.shields.io/github/languages/top/agentux-os/agentux-apps?label=language&labelColor=0b0d10&color=4f7d0b"></a>
  <a href="https://agentuxos.org"><img alt="Website" src="https://img.shields.io/badge/website-agentuxos.org-c6f36b?labelColor=0b0d10"></a>
</p>

AgentUX Apps contains the web experiences for the AgentUX platform.

The repository is continuously checked by its package scripts. It is not a release artifact: the current web experience follows the `main` branch and consumes the versioned contracts exposed by [AgentUX Command](https://github.com/agentux-os/agentux-command) and [AgentUX Protocol](https://github.com/agentux-os/agentux-protocol).

The first application is the remote AgentUX Command experience. It includes AgentUX Office: a visual 2D command center that projects real organizational state, missions, agents, runs and incidents for leadership.

## Command console

`apps/command` is the fleet console for operators: every node with its state, agents (signed in, versions, plan usage, usage limits), spending and runs; per node, test an agent, lift a limit, cancel a run or answer an approval; for several nodes at once, test an agent, lift a limit or push agent preferences (held at each node for someone there unless its policy allows it). It issues enrollment tokens, with ready provision files for new VMs, and approves or revokes enrolled nodes. `npm run serve:command` serves fixture data locally on port 4174. The production path serves the released bundle at `/console/` from Command, on the same origin as its OIDC session; the browser never receives a shared service token. Command must pin the Console release before that route is available in its published image.

### Mission workspace

The Command Console's **Missions** workspace is the remote operator view for
organization runs coordinated across enrolled nodes. It is separate from the
single-machine, local cockpit in `agentux-desktop`; Office remains the
organization-wide overview. The workspace reads Command's organization run
list and run detail APIs, replays the existing organization event log from a
run's creation time, and follows `/v1/organizations/<org>/events/stream` from
the returned durable cursor. EventSource resumes with Command's
`Last-Event-ID`; duplicate event IDs are ignored and timeline rows follow the
event log cursor.

Run and step states, attempt numbers, node assignments, approval requests,
decisions, and artifacts come from current run records, Office projections,
and current run/step/approval/session events. Unknown event types remain
readable in the timeline. Approval decisions use the
operator's `approval.decide` grant and Command's organization-scoped,
idempotent resolution API. Cancellation uses `node.command`; stale projections
disable it, and the UI says when Command cannot confirm delivery to a
disconnected node. No pause/resume, free-form chat, delegation controls, or
synthetic task payloads are presented.

**Agent activity** shows the run's typed AUXP execution activity
(`execution.activity.v1`) as a tree, above the run timeline: plans, tasks and
their sub-tasks (by `parentTaskId`), each task's status and attempts (a retry
keeps the task's identity and counts earlier attempts), tool calls with their
progress, delegations, assignments and handoffs with whether a result came
back, and published artifacts. It loads
`/v1/organizations/<org>/runs/<run>/activity` page by page from its `next`
cursor and adds `execution.activity` events from the live stream. Entries are
deduplicated by event ID and kept in Command's log order and each node's own
sequence; the panel says that events from different nodes have no common
order. Everything comes from what nodes reported: nothing is inferred from
run status or narration, and the contract carries no raw tool input or
output. Text from nodes is escaped, and only `https` artifact links open
(`artifact://` references stay text). Entries of another schema version or of
a type this console does not know are counted, not shaped into tasks. The
panel reports the node's freshness and any `historyGap` Command returns, and
falls back to the run timeline when a Command does not serve the endpoint,
refuses access, or a node sends no typed activity. Its logic is
`apps/command/activity.js`.

The workspace states whether the stream is live, reconnecting, stale,
unavailable, or offline. It limits the initial run list rendering and supports
search, with node, approval, and artifact context kept alongside the selected
run. Command currently returns at most 200 runs per organization and provides
no pagination parameter for that endpoint; older runs therefore cannot be
loaded by the current API.

### Starting a mission

**New mission…** in the Missions view guides an operator who is not a
developer from an outcome to a started run, without a model
([ADR 0028](https://github.com/agentux-os/agentux/blob/main/docs/adr/0028-guided-mission-intake.md)):

1. **What do you want done?** The operator writes the goal in their own
   words and picks one of the missions in the organization's newest
   published definition. Missions are listed by name, area and success
   criteria, and the ones sharing words with the goal come first. A mission
   without a workflow is shown but cannot be picked, and the operator is
   told that an organization editor can add one.
2. **The details:** what the agent should do (prefilled with the goal), the
   repository, an optional title, and whether Command chooses the node or
   the operator names one. These are exactly what Command's
   `POST /v1/organizations/<org>/runs` takes.
3. **Check and start:** the proposal in plain words:
   - each step of the mission's workflow (agent work, approval gates and who
     decides them, steps only recorded);
   - each node of the organization, whether it could take the run and why not
     (offline, command connection closed, draining, missing or signed-out
     agent), and the node Command would pick, previewed with Command's
     placement rules;
   - the access it takes;
   - what is still missing.

   **Start the mission** is enabled only when nothing is missing. A run no
   node can take yet may still start, and it waits as Command keeps it.

Nothing is sent before the operator confirms. If Command refuses, the reason
is explained and nothing is started. A started run opens in the mission
workspace, where its steps, approvals and activity are followed. Its logic
is `apps/command/intake.js`.

### Schedules

**Schedules** lists the organization's mission schedules from Command
(`/v1/organizations/<org>/schedules`): each one's mission, owner, state,
cron expression and IANA time zone or one-time UTC time, next and last
firing, and its missed-firing (`skip`, `run_once`, `run_all`) and concurrency
(`skip`, `queue`, `allow`) policies. Times are shown in the zone the
recurrence is calculated in, and the zone is always named. A schedule's
firings show whether each started a run, was skipped, or failed to start,
with Command's reason, and a started run links to it in the Mission
workspace.

Operators with `node.command` in the organization create, edit, pause,
resume and delete schedules; with only `organization.read` they see them and
are told what changing them takes. Every change goes to Command and the view
is then reloaded from it, so a refused change is reported and never shown as
done. An edit carries the revision it started from: if someone saved first,
the form says so and saving again is a deliberate choice to replace their
change. The view says that a firing only starts a run, which still goes
through node policy and human approval gates. Its logic is
`apps/command/schedules.js` and `apps/command/schedule-workspace.js`, which
Office's Schedules page uses too (each app ships a copy;
`scripts/shared-schedules.mjs` fails the checks if they differ).

### Catalog

**Catalog** shows the organization's tool catalog from Command
(`/v1/organizations/<org>/catalog`): the `catalog` section of a published
definition (MCP servers, skills, instructions, node policy and permission
defaults). It says which version is in force, when and by whom it was
assigned, and whether it came from a rollback, with a summary such as "2 of 3
node(s) applied v4 · 1 waiting". Each node of the organization has a row
with its status (applied, sending, waiting for someone at the node, refused,
failed with the node's error code, unreachable, or not taking catalogs),
the version and revision it holds, and every rule where its own stricter
policy won over the organization's. Nodes with problems come first.

Operators with `organization.publish` can roll back to an earlier published
version; nodes get it as a new revision, and a version Command refuses (the
catalog in force, or one without a catalog) is reported in the activity
log. With only `organization.read` the view is read-only. Its logic is
`apps/command/catalog.js`.

## Releases and CI, per app

Each app has its own version (`apps/<app>/VERSION`), CI and release:

| App | Workflow | Tag | Release |
|---|---|---|---|
| Office (`apps/office`: floor and editor) | `office.yml`: unit and browser tests, bundle, image | `office-v<version>` | `agentux-office-<version>.tar.gz` (+ `.sha256`) on a GitHub release; `ghcr.io/agentux-os/agentux-office:<version>` |
| Command console (`apps/command`) | `console.yml`: tests, bundle | `console-v<version>` | `agentux-console-<version>.tar.gz` (+ `.sha256`) on a GitHub release |

A pull request runs only the workflows of the apps it touches. `npm run bundle -- office` (or `command`) builds a bundle locally into `dist/`: the app's static files without tests, reproducible (sorted, fixed owner and time). The Command image serves Office at `/office/`; it will also serve Console at `/console/` after pinning the Console release. Both use the signed-in operator's same-origin session and Command's authorization checks. `npm run serve` and `npm run serve:command` are local fixture servers only. The standalone Office image is for demos and does not connect to Command.

```sh
podman run -p 4173:4173 ghcr.io/agentux-os/agentux-office:0.1.0
```

## Planned layout

```text
apps/
  command/       remote control plane UI
  office/        2D organization and operations view
packages/
  ui/            shared AgentUX components and tokens
  protocol/      generated client types when the contract stabilizes
```

Office is a visualization and interaction surface, not an execution engine. The source of truth remains AgentUX Command for organizational state and AgentUX Core for local technical execution.

## Product boundaries

- `agentux-command` owns the remote server and product state.
- `agentux-apps` owns browser interfaces and shared UI.
- `agentux-desktop` remains the local Tauri cockpit.
- `agentux-core` remains the local runtime and node execution layer.

## Office

`apps/office` is AgentUX Office: an organization as AgentUX Command sees it,
for its leaders.

- **Floor**: the organization's nodes (reporting or not), agents and runs (a
  node's runs and mission runs), filtered by area, mission and status.
- **Metrics**: work in motion, what is blocked, approvals waiting, and nodes
  reporting.
- **Timeline**: what happened, newest first, and who did it.
- **Decision queue**: pending approvals, decided through Command. A gate a
  person must pass refuses service tokens, expired approvals cannot be
  decided, and every outcome is said plainly (recorded, not allowed, already
  decided, gone, Command unavailable).
- **Live**: after loading the projection, Office follows the organization's
  event stream (`/v1/organizations/<org>/events/stream`) from its last event
  and reloads the projection as events arrive. The header says whether the
  stream is live or reconnecting, and a banner says when the projection is
  stale (no node reports), degraded (some do not), empty, denied or
  unavailable. Office retries on its own while Command is unavailable.

```sh
npm test
npm run serve            # demo data, http://127.0.0.1:4173
```

The local Office and Command servers use fixture data only. Production Office
and Console are served by Command on the same origin, use the operator's OIDC
session, and rely on Command to authorize every request. No web server forwards
a shared service token on behalf of its visitors. `apps/office/model.js`
turns a projection into what the page shows, and `apps/office/api.js` talks
to Command. Both are tested (`api.test.mjs`, `model.test.mjs`): loading,
empty, stale, degraded, denied, unavailable and populated states, approval
outcomes, and the live stream.

### Schedules

`schedules.html`, linked from the floor and the editor, is the same
Schedules view as the Command console's, for the configured organization:
its mission schedules with their zone, next and last firing, policies and
firings, and create, edit, pause, resume and delete for operators with
`node.command`. A firing's run opens on the floor at its address
(`./#/run/<id>`). The missions offered in the form are those of the
organization's projection. Without Command it shows demo schedules kept in
memory, with Command's rules for revisions and pause and resume.

### Organization editor

`apps/office/editor.html` (linked from the floor) is where leaders change the
organization: its name and publication policy, areas, roles and their
permissions, agents and their roles, missions, approval gates, and workflows
step by step. It edits drafts in AgentUX Command
([organization definitions](https://github.com/agentux-os/agentux-command#organization-definitions)):

- **Problems** are shown as you type: missing or duplicate ids, references to
  roles, areas, missions or gates that do not exist, a step going outside its
  workflow, unknown permissions, a human-required gate no human role can pass.
  These are Command's checks, and Command checks again on save and publish.
- **Changes** from the published version: added, removed and changed areas,
  roles, agents, missions, gates and workflow steps, field by field.
- **Saving** sends the revision you edited (`If-Match`). If someone saved the
  draft in between, the editor says so, keeps your changes on screen, and
  offers to load theirs. Nothing is silently overwritten.
- **Review**: someone else (with `approval.decide`) approves a revision or asks
  for changes. When the organization's publication policy is
  `review-required`, only an approved revision can be published, and a later
  save needs a new approval.
- **Publishing** freezes the version: Command runs missions from it and Office
  shows it. **History** lists every version. A new draft starts from the
  published version, or from any earlier one, which is how a rollback is
  done.
- Without `organization.edit` the editor is read-only, and every refusal from
  Command is explained.

When served by Command at `/office/`, the editor uses the same-origin operator
session and Command's capability checks. The local `serve-office` uses demo
data only (`createFixtureDefinitionsApi`).

**Drill-down**: every desk, event and approval opens its detail in a modal, and the
address (`#/run/<id>`, `#/node/<id>`, `#/mission/<id>`, ...) links straight to
it. A detail shows what the projection knows (never a guessed value), links to
related areas, missions, runs, nodes and approvals, and the entity's events
from the organization's log (last 7 days). For an event, it shows the events
of its chain (same `correlationId`, or caused by it). Missing artifacts, a
stale projection, an offline node and an unavailable log are each said. Desks
are links (Tab, Enter). The modal keeps focus inside, and Escape, Close or
a click outside closes it and leaves its address. **Deciding** an approval
asks first, in a modal: what is decided, and an optional reason recorded with
the decision. **Publishing** in the editor first shows the changes from the
published version in a modal.

**Dependable**:
- **Accessible**: errors are announced as alerts and other states as status.
  Desks, events and approvals work from the keyboard, focus moves to what
  opens, and axe finds no serious or critical problem on the floor, a detail
  or the editor (checked in CI).
- **Decisions**: a decision is sent once, however often it is pressed, and
  never retried by itself. The same decision always carries the same
  idempotency key, so retrying by hand is safe. 401, 403, 409 and 503 each say
  what happened.
- **Large organizations**: the floor draws 300 desks at a time and says how
  many more there are. Filters reach the rest. The model handles 12,500 desks
  within a test budget.
- **Command unavailable**: Office retries after 2 s, doubling up to a minute
  with jitter, and says when it will try again.
- **Languages**: English and Brazilian Portuguese, following the browser
  (`config.locale` overrides).
- **Metrics**: `agentuxOffice.metrics` in the console: loads, failures, load
  and render times, reconnects, decisions. Nothing leaves the browser.

```sh
npx playwright install chromium   # once
npm run test:browser              # Office in Chromium against a fake Command
```
