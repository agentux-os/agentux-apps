// The schedule view is one module in two bundles: apps/command and
// apps/office each ship a copy, which must stay the same.
import { readFile } from 'node:fs/promises';

export const SHARED = ['schedules.js', 'schedule-workspace.js'];

export async function checkSharedSchedules() {
  for (const file of SHARED) {
    const [command, office] = await Promise.all(['command', 'office'].map((app) => readFile(new URL(`../apps/${app}/${file}`, import.meta.url), 'utf8')));
    if (command !== office) throw new Error(`apps/command/${file} and apps/office/${file} differ: change both (cp apps/command/${file} apps/office/)`);
  }
}
