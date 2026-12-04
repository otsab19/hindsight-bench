import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { loadTasks } from '../src/tasks/load.js';
import { validateTasks } from '../src/validate.js';

const root = path.resolve(import.meta.dirname, '..');
const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hindsight-demo-')), 'demo');
afterAll(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));

describe('the demo repository (examples/demo)', () => {
  it('builds, and every task is fair: unchanged fails, the real fix passes, no prompt warnings', async () => {
    const created = spawnSync('node', [path.join(root, 'examples/demo/create.mjs'), dir], {
      encoding: 'utf8',
    });
    expect(created.status, created.stderr).toBe(0);
    const config = await loadConfig({ cwd: dir });
    const tasks = loadTasks(config.tasksPath);
    expect(tasks).toHaveLength(6);
    const results = await validateTasks({ config, tasks });
    expect(results.map((result) => [result.taskId, result.verdict, result.warnings])).toEqual(
      tasks.map((task) => [task.id, 'ok', []]),
    );
  });
});
