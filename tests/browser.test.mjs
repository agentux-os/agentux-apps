// Office in a real browser (Chromium, through Playwright) against a fake
// Command: accessibility (axe), keyboard approval, repeated submission, a
// slow network, Command unavailable, a large organization and Portuguese.
//
//   npx playwright install chromium   # once
//   npm run test:browser
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extname, join, normalize } from 'node:path';
import { chromium } from 'playwright';

const axe = await readFile(fileURLToPath(new URL('../node_modules/axe-core/axe.min.js', import.meta.url)), 'utf8');

const projection = (overrides = {}) => ({
  organizationId: 'acme', schemaVersion: 'office-projection.v1', definitionVersion: 'definition-2', projectedAt: new Date().toISOString(),
  source: 'command-postgres', freshness: 'fresh', lastEventId: 'e1',
  organization: { id: 'acme', name: 'Acme Robotics' },
  areas: [{ id: 'eng', name: 'Engineering' }], missions: [{ id: 'ship', area_id: 'eng', name: 'Ship a release' }],
  agents: [{ id: 'dev-1', role_id: 'dev' }],
  nodes: [{ id: 'node-a', presence: 'online', status: 'online', connected: true }],
  runs: [{ id: 'run-1', kind: 'mission', missionId: 'ship', status: 'waiting', step: 'review' }],
  approvals: [{ id: 'ap-1', runId: 'run-1', title: 'Ship a release: review', status: 'pending', policy: 'human-required' }],
  artifacts: [],
  events: [{ eventId: 'e1', eventType: 'mission.run.gate_waiting', runId: 'run-1', occurredAt: new Date().toISOString(), data: { runId: 'run-1', step: 'review' } }],
  ...overrides
});

/** The fake Command's behavior, changed by each test. */
const scenario = { delay: 0, status: 200, body: projection(), resolves: 0, decisions: [] };
const command = createServer((request, response) => {
  const url = new URL(request.url, 'http://x');
  const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
  if (url.pathname === '/v1/office/projection') {
    return setTimeout(() => (scenario.status === 200 ? send(200, scenario.body) : send(scenario.status, { error: 'projection_unavailable' })), scenario.delay);
  }
  if (url.pathname.endsWith('/events/stream')) { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(': open\n\n'); return; }
  if (url.pathname.endsWith('/events')) return send(200, { events: [], next: 0 });
  if (url.pathname.endsWith('/resolve')) {
    scenario.resolves += 1;
    let body = '';
    request.on('data', (c) => { body += c; });
    return request.on('end', () => { scenario.decisions.push(JSON.parse(body)); setTimeout(() => send(200, { ok: true, organizationId: 'acme', approvalId: 'ap-1', decision: JSON.parse(body).decision }), 300); });
  }
  if (url.pathname === '/v1/auth/me') return send(200, { subject: 'oidc:maya', organizations: { acme: scenario.grants } });
  const schedulePath = /^\/v1\/organizations\/acme\/schedules(?:\/([^/]+)(?:\/(pause|resume))?)?$/.exec(url.pathname);
  if (schedulePath) {
    const [, id, action] = schedulePath;
    const schedule = scenario.schedules[id];
    if (!id) return send(200, { organizationId: 'acme', schedules: Object.values(scenario.schedules).filter((s) => s.status !== 'deleted') });
    if (!schedule) return send(404, { error: 'schedule not found' });
    if (request.method === 'GET') return send(200, { schedule, occurrences: scenario.occurrences });
    if (scenario.scheduleRefusal) return send(scenario.scheduleRefusal, { error: 'forbidden' });
    if (action === 'pause') { schedule.status = 'paused'; schedule.revision += 1; return send(200, schedule); }
    if (action === 'resume') { schedule.status = 'active'; schedule.revision += 1; return send(200, schedule); }
  }
  send(404, { error: 'not found' });
});
const scheduleFixture = () => ({
  scheduleId: 'schedule-1', organizationId: 'acme', name: 'Weekly release', status: 'active', revision: 1,
  input: { missionId: 'ship', repository: 'acme/app', prompt: 'Cut the release candidate' },
  cron: '0 9 * * 1', timezone: 'America/Sao_Paulo', runAt: null, missedPolicy: 'run_once', concurrencyPolicy: 'skip',
  nextRunAt: '2026-12-14T12:00:00Z', lastRunAt: '2026-12-07T12:00:00Z', lastRunId: 'run-1', createdBy: 'oidc:maya', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z'
});
Object.assign(scenario, {
  grants: ['organization.read', 'node.command'],
  schedules: { 'schedule-1': scheduleFixture() },
  occurrences: [{ scheduleId: 'schedule-1', scheduledFor: '2026-12-07T12:00:00Z', runId: 'run-1', status: 'dispatched', error: '', run: { runId: 'run-1', status: 'waiting' } }],
  scheduleRefusal: 0
});

let browser;
const servers = [];
const officeRoot = fileURLToPath(new URL('../apps/office/', import.meta.url));
const contentTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const start = (env) => new Promise((resolve) => {
  const port = 42000 + Math.floor(Math.random() * 2000);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../scripts/serve-office.mjs', import.meta.url))], { env: { ...process.env, PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  servers.push(child);
  child.stdout.once('data', () => resolve(`http://127.0.0.1:${port}`));
});
const startConnected = () => new Promise((resolve) => {
  const server = createServer(async (request, response) => {
    if (request.url === '/config.js') {
      response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' });
      response.end('globalThis.AGENTUX_OFFICE_CONFIG = { command: true, organizationId: "acme", signIn: true };');
      return;
    }
    if (request.url.startsWith('/v1/')) {
      const controller = new AbortController();
      response.on('close', () => controller.abort());
      try {
        const upstream = await fetch(`http://127.0.0.1:${command.address().port}${request.url}`, {
          method: request.method,
          headers: { accept: request.headers.accept || 'application/json', ...(request.headers['content-type'] ? { 'content-type': request.headers['content-type'] } : {}) },
          signal: controller.signal,
          ...(request.method === 'GET' || request.method === 'HEAD' ? {} : { body: request, duplex: 'half' })
        });
        response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json' });
        if (!upstream.body) return response.end();
        for await (const chunk of upstream.body) response.write(chunk);
        response.end();
      } catch (error) {
        if (!controller.signal.aborted) {
          response.writeHead(502, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: error.message }));
        }
      }
      return;
    }
    const requested = request.url === '/' ? '/index.html' : decodeURIComponent(request.url.split('?')[0]);
    const path = normalize(join(officeRoot, requested));
    if (!path.startsWith(officeRoot)) return response.writeHead(403).end('forbidden');
    try {
      response.writeHead(200, { 'content-type': contentTypes[extname(path)] || 'text/plain' });
      response.end(await readFile(path));
    } catch {
      response.writeHead(404).end('not found');
    }
  });
  servers.push(server);
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
});
let demo, live;

before(async () => {
  await new Promise((resolve) => command.listen(0, '127.0.0.1', resolve));
  demo = await start({});
  live = await startConnected();
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); for (const s of servers) s.kill ? s.kill() : s.close(); command.close(); });

async function page(url, options = {}) {
  const context = await browser.newContext({ locale: 'en-US', ...options });
  const p = await context.newPage();
  // A page error fails loudly instead of as a timeout later.
  p.on('pageerror', (error) => console.error(`page error at ${url}: ${error.message}`));
  await p.goto(url);
  return p;
}

async function violations(p) {
  // Measured at rest, not halfway through an entry animation.
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.addScriptTag({ content: axe });
  const result = await p.evaluate(async () => globalThis.axe.run(document, { resultTypes: ['violations'] }));
  return result.violations.filter((v) => ['serious', 'critical'].includes(v.impact)).map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

test('the floor, a detail and the editor have no serious accessibility problems', async () => {
  const floor = await page(`${demo}/`);
  await floor.waitForSelector('a.desk');
  assert.deepEqual(await violations(floor), []);
  await floor.goto(`${demo}/#/run/run-fulfillment`);
  await floor.waitForSelector('#detail[open] #detail-title');
  assert.deepEqual(await violations(floor), []);
  const editor = await page(`${demo}/editor.html`);
  await editor.waitForSelector('#history li');
  assert.deepEqual(await violations(editor), []);
});

test('an approval is confirmed in a modal, from the keyboard, once however often it is pressed', async () => {
  Object.assign(scenario, { delay: 0, status: 200, body: projection(), resolves: 0, decisions: [] });
  const p = await page(`${live}/`);
  const approve = p.locator('button[data-approval="ap-1"][data-decision="approved"]');

  // Cancel decides nothing.
  await approve.focus();
  await p.keyboard.press('Enter');
  await p.waitForSelector('#decision[open]');
  assert.match(await p.textContent('#decision-title'), /Approve this/);
  await p.keyboard.press('Escape');
  await p.waitForSelector('#decision:not([open])', { state: 'attached' });
  assert.equal(scenario.resolves, 0, 'cancelled');

  // Confirmed with a reason; pressed again and again, sent once.
  await approve.focus();
  await p.keyboard.press('Enter');
  await p.waitForSelector('#decision[open]');
  await p.fill('#decision-reason', 'Looks right to me');
  await p.focus('#decision-confirm');
  await p.keyboard.press('Enter');
  await p.keyboard.press('Enter');
  await approve.click({ force: true, timeout: 500 }).catch(() => {});
  await p.waitForFunction(() => globalThis.agentuxOffice.metrics.decisions === 1);
  await p.waitForTimeout(800);
  assert.equal(scenario.resolves, 1, 'one request');
  assert.equal(scenario.decisions[0].reason, 'Looks right to me');
  assert.equal(await p.evaluate(() => globalThis.agentuxOffice.metrics.decisions), 1);
});

test('a live update keeps the keyboard focus where it was', async () => {
  Object.assign(scenario, { delay: 0, status: 200, body: projection() });
  const p = await page(`${live}/`);
  const approve = p.locator('button[data-approval="ap-1"][data-decision="approved"]');
  await approve.focus();
  const renders = await p.evaluate(() => globalThis.agentuxOffice.metrics.renders);
  // What the live stream does when an event arrives: the floor is redrawn.
  await p.evaluate(() => document.getElementById('clear-filters').click());
  await p.focus('button[data-approval="ap-1"][data-decision="approved"]');
  await p.evaluate(() => document.getElementById('status-filter').dispatchEvent(new Event('change')));
  await p.waitForFunction((before) => globalThis.agentuxOffice.metrics.renders > before, renders);
  assert.equal(
    await p.evaluate(() => document.activeElement?.dataset?.decision),
    'approved',
    'focus is back on the same button after the redraw'
  );
});

test('details open in a modal that Escape closes, leaving the address', async () => {
  Object.assign(scenario, { delay: 0, status: 200, body: projection() });
  const p = await page(`${live}/`);
  await p.click('a.desk[href="#/run/run-1"]');
  await p.waitForSelector('#detail[open] #detail-title');
  assert.equal(new URL(p.url()).hash, '#/run/run-1');
  assert.equal(await p.evaluate(() => document.activeElement.id), 'detail-close', 'focus moves into the modal');
  // A related link opens its detail in the same modal.
  await p.click('#detail a[href="#/mission/ship"]');
  await p.waitForFunction(() => document.getElementById('detail-title').textContent === 'Ship a release');
  await p.keyboard.press('Escape');
  await p.waitForSelector('#detail:not([open])', { state: 'attached' });
  await p.waitForFunction(() => location.hash === '');
});

test('a slow Command shows loading, then the organization', async () => {
  Object.assign(scenario, { delay: 1500, status: 200, body: projection() });
  const p = await page(`${live}/`);
  await p.waitForSelector('#state-banner:not([hidden])');
  assert.match(await p.textContent('#state-banner'), /Loading/);
  await p.waitForSelector('a.desk', { timeout: 5000 });
  assert.equal(await p.isHidden('#state-banner'), true);
  assert.ok(await p.evaluate(() => globalThis.agentuxOffice.metrics.lastLoadMs) >= 1400);
});

test('Command unavailable is an alert, and Office says when it retries', async () => {
  Object.assign(scenario, { delay: 0, status: 503 });
  const p = await page(`${live}/`);
  await p.waitForSelector('#state-banner[role="alert"]');
  assert.match(await p.textContent('#state-banner'), /projection_unavailable|unavailable/);
  await p.waitForFunction(() => /retrying in \d+ s/.test(document.getElementById('connection-status').textContent));
  Object.assign(scenario, { status: 200, body: projection() });
});

test('a large organization draws 300 desks and says how to see the rest', async () => {
  const runs = Array.from({ length: 5000 }, (_, i) => ({ id: `run-${i}`, missionId: 'ship', status: i % 2 ? 'running' : 'failed' }));
  Object.assign(scenario, { delay: 0, status: 200, body: projection({ runs }) });
  const p = await page(`${live}/`);
  await p.waitForSelector('a.desk');
  assert.equal(await p.locator('a.desk').count(), 300);
  assert.match(await p.textContent('#floor-more'), /Showing 300 of 5002/);
  assert.ok(await p.evaluate(() => globalThis.agentuxOffice.metrics.lastRenderMs) < 1000, 'render within a second');
  await p.selectOption('#status-filter', 'blocked');
  assert.equal(await p.locator('a.desk').count(), 300);
  Object.assign(scenario, { body: projection() });
});

test('Office speaks Portuguese to a Portuguese browser', async () => {
  Object.assign(scenario, { delay: 0, status: 200, body: projection() });
  const p = await page(`${live}/`, { locale: 'pt-BR' });
  await p.waitForSelector('a.desk');
  assert.equal(await p.textContent('[data-i18n="label.active"]'), 'Trabalho ativo');
  assert.equal(await p.textContent('button[data-decision="approved"]'), 'Aprovar');
  assert.equal(await p.getAttribute('html', 'lang'), 'pt-BR');
});

test('the schedules page and its form have no serious accessibility problems', async () => {
  const p = await page(`${demo}/schedules.html`);
  await p.waitForSelector('#schedule-detail-title:not(:empty)');
  await p.waitForFunction(() => document.getElementById('schedule-detail-title').textContent !== 'Schedule details');
  assert.deepEqual(await violations(p), []);
  await p.click('#schedule-new');
  await p.waitForSelector('#schedule-dialog[open]');
  assert.deepEqual(await violations(p), []);
});

test('a schedule is paused and resumed in Command, a refusal changes nothing, and a firing opens its run on the floor', async () => {
  scenario.schedules = { 'schedule-1': scheduleFixture() };
  scenario.grants = ['organization.read', 'node.command'];
  const p = await page(`${live}/schedules.html`);
  await p.waitForSelector('[data-schedule-action="pause"]:not([disabled])');
  assert.match(await p.textContent('#schedule-detail'), /Mon, 14 Dec 2026, 09:00 \(America\/Sao_Paulo\)/, 'next firing in the schedule zone');
  await p.click('[data-schedule-action="pause"]');
  await p.waitForSelector('[data-schedule-action="resume"]');
  assert.equal(scenario.schedules['schedule-1'].status, 'paused');
  await p.click('[data-schedule-action="resume"]');
  await p.waitForSelector('[data-schedule-action="pause"]:not([disabled])');
  assert.equal(scenario.schedules['schedule-1'].status, 'active');

  scenario.scheduleRefusal = 403;
  await p.click('[data-schedule-action="pause"]');
  await p.waitForFunction(() => /permission/.test(document.getElementById('schedule-state').textContent));
  assert.equal(scenario.schedules['schedule-1'].status, 'active');
  assert.ok(await p.$('[data-schedule-action="pause"]'), 'still shown as active');
  scenario.scheduleRefusal = 0;

  await p.click('#schedule-detail table a[href="./#/run/run-1"]');
  await p.waitForSelector('#detail[open] #detail-title');
  assert.equal(new URL(p.url()).hash, '#/run/run-1');
});

test('a reader sees the schedules and is told what changing them takes', async () => {
  scenario.grants = ['organization.read'];
  const p = await page(`${live}/schedules.html`);
  await p.waitForSelector('[data-schedule-action="edit"]');
  assert.ok(await p.isDisabled('[data-schedule-action="edit"]'));
  assert.ok(await p.isDisabled('#schedule-new'));
  assert.match(await p.textContent('#schedule-detail'), /takes node\.command/);
  scenario.grants = ['organization.read', 'node.command'];
});
