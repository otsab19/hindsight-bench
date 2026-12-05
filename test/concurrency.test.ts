import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunManifest, readRecords } from '../src/results/store.js';
import { runBench } from '../src/run.js';
import { TaskSchema } from '../src/tasks/schema.js';
import { mapPool } from '../src/util/pool.js';
import { validateTasks } from '../src/validate.js';
import { agentScript, jsSlugRepo, testConfig } from './helpers.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

/** Four tasks on the slug bug, and an agent that logs when it starts and ends. */
function setup() {
  const fixture = jsSlugRepo();
  cleanups.push(fixture.repo.cleanup);
  const { dir } = fixture.repo;
  const log = path.join(dir, '..', `${path.basename(dir)}-agents.log`);
  cleanups.push(() => fs.rmSync(log, { force: true }));
  const agent = agentScript(
    dir,
    'slow',
    `import fs from 'node:fs';
import path from 'node:path';
const task = path.basename(process.cwd()).replace(/-[^-]+$/, '');
const note = (event) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ task, event, at: Date.now() }) + '\\n');
note('start');
await new Promise((resolve) => setTimeout(resolve, 400));
fs.writeFileSync('src/slug.js', "export const slug = (text) => text.trim().toLowerCase().replace(/\\\\s+/g, '-');\\n");
note('end');`,
  );
  const config = testConfig(dir, {
    checks: [{ name: 'hidden', run: 'node --test {hiddenTests}', failureMode: 'hidden_test_fail' }],
    runners: { slow: { command: agent } },
  });
  const tasks = ['one', 'two', 'three', 'four'].map((id) =>
    TaskSchema.parse({ ...fixture.task, id }),
  );
  const mostAtOnce = () => {
    const events = fs
      .readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event: string; at: number })
      // An end and a start in the same millisecond don't overlap.
      .sort((a, b) => a.at - b.at || (a.event === 'end' ? -1 : 1));
    let running = 0;
    let most = 0;
    for (const { event } of events) {
      running += event === 'start' ? 1 : -1;
      most = Math.max(most, running);
    }
    return most;
  };
  return { config, tasks, mostAtOnce };
}

describe('concurrency', () => {
  it('runs tasks side by side, each task variant by variant', async () => {
    const { config, tasks, mostAtOnce } = setup();
    const output = await runBench({
      config,
      tasks,
      variants: [
        { name: 'first', runner: 'slow' },
        { name: 'second', runner: 'slow' },
      ],
      concurrency: 2,
      runId: 'together',
    });
    expect(mostAtOnce()).toBe(2);
    expect(output.records.every((record) => record.passed)).toBe(true);
    // Returned in task order whatever finished first.
    expect(output.records.map((record) => `${record.taskId}/${record.variant}`)).toEqual(
      tasks.flatMap((task) => [`${task.id}/first`, `${task.id}/second`]),
    );
    // The JSONL is in finishing order, but the baseline still comes first, overall and per task.
    const lines = readRecords(output.jsonlPath);
    expect(lines).toHaveLength(8);
    expect(lines[0]?.variant).toBe('first');
    for (const task of tasks) {
      const order = lines.filter((record) => record.taskId === task.id).map((r) => r.variant);
      expect(order).toEqual(['first', 'second']);
    }
    const manifest = JSON.parse(fs.readFileSync(output.manifestPath, 'utf8')) as RunManifest;
    expect(manifest.concurrency).toBe(2);
  });

  it('validates tasks side by side and reports them in order', async () => {
    const { config, tasks } = setup();
    const done: number[] = [];
    const results = await validateTasks({
      config,
      tasks,
      concurrency: 3,
      onTask: (_, position) => done.push(position.done),
    });
    expect(results.map((result) => [result.taskId, result.verdict])).toEqual(
      tasks.map((task) => [task.id, 'ok']),
    );
    expect(done).toEqual([1, 2, 3, 4]);
  });

  it('starts nothing new after a failure, and waits for what is running', async () => {
    const started: number[] = [];
    let running = 0;
    const work = async (item: number) => {
      started.push(item);
      running += 1;
      await new Promise((resolve) => setTimeout(resolve, item === 1 ? 5 : 30));
      running -= 1;
      if (item === 1) throw new Error('boom');
      return item;
    };
    await expect(mapPool([1, 2, 3, 4, 5], 2, work)).rejects.toThrow('boom');
    expect(running).toBe(0);
    expect(started).toEqual([1, 2]);
    expect(await mapPool([3, 1, 2], 8, async (item) => item * 10)).toEqual([30, 10, 20]);
  });
});
