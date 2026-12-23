import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../apps/command/index.html', import.meta.url), 'utf8');
const script = await readFile(new URL('../apps/command/app.js', import.meta.url), 'utf8');
const mission = await readFile(new URL('../apps/command/mission.js', import.meta.url), 'utf8');
const workspace = await readFile(new URL('../apps/command/mission-workspace.js', import.meta.url), 'utf8');
const typedActivity = await readFile(new URL('../apps/command/activity.js', import.meta.url), 'utf8');
const schedules = await readFile(new URL('../apps/command/schedules.js', import.meta.url), 'utf8');
const scheduleWorkspace = await readFile(new URL('../apps/command/schedule-workspace.js', import.meta.url), 'utf8');
const sonar = await readFile(new URL('../apps/command/sonar.js', import.meta.url), 'utf8');
const sonarReport = await readFile(new URL('../apps/command/sonar-report.js', import.meta.url), 'utf8');
const css = await readFile(new URL('../apps/command/styles.css', import.meta.url), 'utf8');
const catalog = await readFile(new URL('../apps/command/catalog.js', import.meta.url), 'utf8');
const intake = await readFile(new URL('../apps/command/intake.js', import.meta.url), 'utf8');

for (const marker of ['node-rows', 'batch', 'prefs-editor', 'token-form', 'enrollments', 'metric-limits', 'mission-view', 'mission-activity', 'mission-approvals', 'agent-activity', 'agent-sonar', 'mission-sonar-report', 'schedule-view', 'schedule-dialog', 'data-view="schedules"', 'catalog-view', 'catalog-rows', 'catalog-rollback', 'data-view="catalog"', 'intake-form', 'intake-draft', 'intake-review', 'intake-start']) {
  if (!html.includes(marker)) throw new Error(`missing Command console surface: ${marker}`);
}
for (const marker of ['commandMany', 'issueTokens', 'limits.clear', 'harness.test', 'preferences.set', 'request.resolve', 'run.cancel', 'escape(', 'mountMissionWorkspace', 'mountScheduleWorkspace', 'openRun']) {
  if (!script.includes(marker)) throw new Error(`missing Command console behavior: ${marker}`);
}
for (const marker of ['activityForEvent', 'orderedActivity', 'approval.decide', 'node.command', 'withCredentials']) {
  if (!(mission + workspace).includes(marker)) throw new Error(`missing mission workspace behavior: ${marker}`);
}
for (const marker of ['buildActivityTree', 'renderActivityTree', 'execution.activity', 'loadRunActivity', 'esc(']) {
  if (!(typedActivity + mission + workspace).includes(marker)) throw new Error(`missing typed agent activity behavior: ${marker}`);
}
for (const marker of ['/schedules', 'expectedRevision', 'node.command', 'organization.read', 'data-open-run', 'esc(', 'run_once', 'queue']) {
  if (!(schedules + scheduleWorkspace).includes(marker)) throw new Error(`missing schedule management behavior: ${marker}`);
}
for (const marker of ['buildSonarModel', 'renderSonarView', 'sliceEntriesAtCursor']) {
  if (!sonar.includes(marker)) throw new Error(`missing Sonar behavior: ${marker}`);
}
for (const marker of ['renderSonarReportPanel', 'data-sonar-unlock-form', 'data-sonar-download-cbom']) {
  if (!sonarReport.includes(marker)) throw new Error(`missing Sonar report behavior: ${marker}`);
}
for (const marker of ['table.nodes', '.agent.limited', '.token-form', '.mission-layout', '.activity-tree', '.firing-table', '.sonar-layout', '.sonar-report', '@media (max-width: 600px)']) {
  if (!css.includes(marker)) throw new Error(`missing Command console style: ${marker}`);
}
await import('../apps/command/api.test.mjs');
await import('../apps/command/mission.test.mjs');
await import('../apps/command/activity.test.mjs');
await import('../apps/command/schedules.test.mjs');
for (const marker of ['catalogRows', 'rollbackChoices', 'organization.publish', 'esc(']) {
  if (!catalog.includes(marker)) throw new Error(`missing catalog behavior: ${marker}`);
}
await import('../apps/command/catalog.test.mjs');
for (const marker of ['missionChoices', 'placementPreview', 'proposal', 'applyDraft', 'draftError', 'node.command', 'esc(']) {
  if (!intake.includes(marker)) throw new Error(`missing guided intake behavior: ${marker}`);
}
await import('../apps/command/intake.test.mjs');
await (await import('./shared-schedules.mjs')).checkSharedSchedules();
await import('../apps/command/sonar.test.mjs');
await import('../apps/command/sonar-report.test.mjs');
const { shipped, version } = await import('./bundle.mjs');
if (shipped('apps/command').some((f) => f.endsWith('.test.mjs'))) throw new Error('the console bundle would ship tests');
version('apps/command');
console.log('validated the Command console');
