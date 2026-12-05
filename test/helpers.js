import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const testDir = dirname(fileURLToPath(import.meta.url));
export const projectRoot = join(testDir, '..');
export const examplesDir = join(projectRoot, 'examples');
export const cliPath = join(projectRoot, 'src', 'cli.js');

export async function loadExample(name) {
  const raw = await readFile(join(examplesDir, name), 'utf8');
  return JSON.parse(raw);
}

export function clockSample(node, local, reference, uncertainty = 0) {
  return { node, local, reference, uncertainty };
}

export function makeDataset(overrides = {}) {
  return {
    meta: { title: 'unit-test-dataset', timeUnit: 'ms' },
    nodes: [],
    clockSamples: [],
    transactions: [],
    commits: [],
    replication: { order: [] },
    snapshots: [],
    ...overrides,
  };
}
