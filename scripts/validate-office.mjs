import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../apps/office/index.html', import.meta.url), 'utf8');
const script = await readFile(new URL('../apps/office/app.js', import.meta.url), 'utf8');
const css = await readFile(new URL('../apps/office/styles.css', import.meta.url), 'utf8');

for (const marker of ['office-grid', 'area-filter', 'mission-filter', 'status-filter', 'event-list', 'approval-list', 'state-banner', 'organization-name', 'config.js']) {
  if (!html.includes(marker)) throw new Error(`missing Office surface: ${marker}`);
}
for (const marker of ['fixtureProjection', 'officeModel', 'matches', 'createCommandApi', 'resolveApproval', 'follow', 'escape(']) {
  if (!script.includes(marker)) throw new Error(`missing Office behavior: ${marker}`);
}
for (const marker of ['.office-grid', '.desk', '.metric-card', '.event-item']) {
  if (!css.includes(marker)) throw new Error(`missing Office style: ${marker}`);
}

for (const marker of ['createCommandApi', 'createFixtureApi', 'loadProjection', 'resolveApproval', 'follow']) {
  const api = await readFile(new URL('../apps/office/api.js', import.meta.url), 'utf8');
  if (!api.includes(marker)) throw new Error(`missing Office API adapter: ${marker}`);
}

await import('../apps/office/api.test.mjs');
await import('../apps/office/model.test.mjs');
await import('../apps/office/detail.test.mjs');
await import('../apps/office/harden.test.mjs');
await import('../apps/office/editor.test.mjs');
await import('./serve-office.test.mjs');
await (await import('./shared-schedules.mjs')).checkSharedSchedules();

const schedulesPage = await readFile(new URL('../apps/office/schedules.html', import.meta.url), 'utf8');
for (const marker of ['schedule-list', 'schedule-detail', 'schedule-dialog', 'schedule-state', 'schedules-page.js', 'back to the floor']) {
  if (!schedulesPage.includes(marker)) throw new Error(`missing schedules surface: ${marker}`);
}
const schedulesScript = await readFile(new URL('../apps/office/schedules-page.js', import.meta.url), 'utf8');
for (const marker of ['mountScheduleWorkspace', 'runHref', '/v1/auth/me', 'createFixtureScheduleApi']) {
  if (!schedulesScript.includes(marker)) throw new Error(`missing schedules behavior: ${marker}`);
}
if (!html.includes('href="schedules.html"')) throw new Error('the floor does not link to the schedules');

const editor = await readFile(new URL('../apps/office/editor.html', import.meta.url), 'utf8');
for (const marker of ['sections', 'problems', 'changes', 'reviews', 'history', 'publish', 'state-banner', 'editor.js']) {
  if (!editor.includes(marker)) throw new Error(`missing editor surface: ${marker}`);
}

const { shipped, version } = await import('./bundle.mjs');
const files = shipped('apps/office');
if (files.some((f) => f.endsWith('.test.mjs'))) throw new Error('the Office bundle would ship tests');
for (const needed of ['index.html', 'editor.html', 'schedules.html', 'app.js', 'editor.js', 'schedules-page.js', 'schedules.js', 'schedule-workspace.js', 'styles.css']) {
  if (!files.includes(needed)) throw new Error(`the Office bundle would miss ${needed}`);
}
version('apps/office');

console.log('validated Office HTML, filtering, event projection and office layout');
