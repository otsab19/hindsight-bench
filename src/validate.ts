import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ResolvedConfig } from './config/load.js';
import type { TrialRecord } from './results/store.js';
import { runBench } from './run.js';
import { lintTask, type TaskWarning } from './tasks/lint.js';
import type { Task } from './tasks/schema.js';
import { mapPool } from './util/pool.js';

export type TaskVerdict = 'ok' | 'broken' | 'flaky';

export interface TaskValidation {
  taskId: string;
  /** noop must fail: the hidden tests catch the bug. */
  noop: TrialRecord;
  /** gold must pass: the real fix passes every check. */
  gold: TrialRecord[];
  verdict: TaskVerdict;
  reason: string;
  /** Prompt problems found by `lintTask` (they don't change the verdict). */
  warnings: TaskWarning[];
}

function safeLint(config: ResolvedConfig, task: Task): TaskWarning[] {
  try {
    return lintTask(config, task);
  } catch {
    return []; // a commit that can't be read is already reported by the runs above
  }
}

/**
 * Check every task is fair before benchmarking with it: with nothing changed it must fail, and with
 * the real fix it must pass (every time, when `repeat` > 1; a fix that passes only sometimes means
 * a flaky test, and the task is reported as flaky).
 */
export async function validateTasks({
  config,
  tasks,
  repeat = 1,
  concurrency = 1,
  onTask,
}: {
  config: ResolvedConfig;
  tasks: Task[];
  repeat?: number;
  /** How many tasks are validated at once. */
  concurrency?: number;
  onTask?: (result: TaskValidation, position: { done: number; total: number }) => void;
}): Promise<TaskValidation[]> {
  // Validation runs aren't benchmark results: they go to a scratch folder.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hindsight-validate-'));
  const scratchConfig: ResolvedConfig = { ...config, resultsDir: scratch };
  let done = 0;
  try {
    return await mapPool(tasks, concurrency, async (task) => {
      const noop = await runBench({
        config: scratchConfig,
        tasks: [task],
        variants: [{ runner: 'noop' }],
        runId: `noop-${task.id}`,
        allowNoChanges: true,
      });
      const gold = await runBench({
        config: scratchConfig,
        tasks: [task],
        variants: [{ runner: 'gold' }],
        trials: Math.max(1, repeat),
        runId: `gold-${task.id}`,
        allowNoChanges: true,
      });
      const noopRecord = noop.records[0] as TrialRecord;
      const goldPasses = gold.records.filter((record) => record.passed).length;
      let verdict: TaskVerdict = 'ok';
      let reason = 'fails as it was, passes with the real fix';
      if (noopRecord.passed) {
        verdict = 'broken';
        reason = 'passes with nothing changed: the hidden tests do not catch the bug';
      } else if (noopRecord.failureMode === 'setup') {
        verdict = 'broken';
        reason = `setup failed: ${noopRecord.summary}`;
      } else if (goldPasses === 0) {
        verdict = 'broken';
        reason = `the real fix fails: ${gold.records[0]?.summary ?? ''}`;
      } else if (goldPasses < gold.records.length) {
        verdict = 'flaky';
        reason = `the real fix passed ${goldPasses} of ${gold.records.length} times`;
      }
      const result: TaskValidation = {
        taskId: task.id,
        noop: noopRecord,
        gold: gold.records,
        verdict,
        reason,
        warnings: safeLint(config, task),
      };
      done += 1;
      onTask?.(result, { done, total: tasks.length });
      return result;
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
