import type { TrialRecord } from '../results/store.js';
import {
  bootstrapCostRatio,
  bootstrapMeanDiff,
  mcnemarExact,
  median,
  passAllK,
  passAtK,
  wilsonInterval,
} from '../stats/index.js';

export interface TaskOutcome {
  taskId: string;
  title: string;
  category: string;
  trials: number;
  passes: number;
  /** Solved in at least half of its trials. */
  solved: boolean;
  failureModes: string[];
  costUsd: number | null;
  medianDurationMs: number | null;
}

export interface SplitStats {
  trials: number;
  passed: number;
  tasks: number;
  tasksSolved: number;
}

export interface RunSummary {
  trials: number;
  passed: number;
  passRate: number;
  interval: { low: number; high: number };
  tasks: TaskOutcome[];
  tasksSolved: number;
  /** pass@k over tasks (at least one of k passes), when every task had k or more trials. */
  passAtK: { k: number; value: number } | null;
  /** pass^k over tasks (all k pass), when every task had k or more trials. */
  passAllK: { k: number; value: number } | null;
  byFailureMode: Record<string, number>;
  byCategory: Record<string, { trials: number; passed: number }>;
  /** Breakdown by `dev` and `holdout`, when tasks carry a `split`. */
  bySplit?: Partial<Record<'dev' | 'holdout', SplitStats>>;
  costUsd: number | null;
  /** Some of the cost was estimated from tokens (config `prices`). */
  costEstimated: boolean;
  costPerSolvedTaskUsd: number | null;
  tokens: { input: number; output: number; cacheRead: number } | null;
  medianDurationMs: number | null;
  tampered: number;
}

export function summarize(records: TrialRecord[]): RunSummary {
  const byTask = new Map<string, TrialRecord[]>();
  for (const record of records) {
    const list = byTask.get(record.taskId) ?? [];
    list.push(record);
    byTask.set(record.taskId, list);
  }

  const tasks: TaskOutcome[] = [...byTask.values()].map((trials) => {
    const first = trials[0] as TrialRecord;
    const passes = trials.filter((trial) => trial.passed).length;
    const costs = trials
      .map((trial) => trial.usage.costUsd)
      .filter((cost): cost is number => typeof cost === 'number');
    return {
      taskId: first.taskId,
      title: first.title,
      category: first.category,
      trials: trials.length,
      passes,
      solved: passes * 2 >= trials.length && passes > 0,
      failureModes: [
        ...new Set(trials.filter((trial) => !trial.passed).map((trial) => trial.failureMode)),
      ],
      costUsd: costs.length > 0 ? costs.reduce((sum, cost) => sum + cost, 0) : null,
      medianDurationMs: median(trials.map((trial) => trial.durationMs)),
    };
  });

  const passed = records.filter((record) => record.passed).length;
  const byFailureMode: Record<string, number> = {};
  const byCategory: Record<string, { trials: number; passed: number }> = {};
  let cost = 0;
  let hasCost = false;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let hasTokens = false;
  for (const record of records) {
    byFailureMode[record.failureMode] = (byFailureMode[record.failureMode] ?? 0) + 1;
    const category = byCategory[record.category] ?? { trials: 0, passed: 0 };
    byCategory[record.category] = category;
    category.trials += 1;
    if (record.passed) category.passed += 1;
    if (typeof record.usage.costUsd === 'number') {
      hasCost = true;
      cost += record.usage.costUsd;
    }
    if (typeof record.usage.inputTokens === 'number') {
      hasTokens = true;
      input += record.usage.inputTokens;
      output += record.usage.outputTokens ?? 0;
      cacheRead += record.usage.cacheReadTokens ?? 0;
    }
  }

  const minTrials = tasks.length > 0 ? Math.min(...tasks.map((task) => task.trials)) : 0;
  const tasksSolved = tasks.filter((task) => task.solved).length;
  const hasSplits = records.some((record) => record.split === 'dev' || record.split === 'holdout');
  const bySplit: Partial<Record<'dev' | 'holdout', SplitStats>> | undefined = hasSplits
    ? (() => {
        const out: Partial<Record<'dev' | 'holdout', SplitStats>> = {};
        for (const split of ['dev', 'holdout'] as const) {
          const splitRecords = records.filter((record) => record.split === split);
          if (splitRecords.length === 0) continue;
          const splitTaskIds = new Set(splitRecords.map((record) => record.taskId));
          const splitTasks = tasks.filter((task) => splitTaskIds.has(task.taskId));
          out[split] = {
            trials: splitRecords.length,
            passed: splitRecords.filter((record) => record.passed).length,
            tasks: splitTasks.length,
            tasksSolved: splitTasks.filter((task) => task.solved).length,
          };
        }
        return out;
      })()
    : undefined;
  return {
    trials: records.length,
    passed,
    passRate: records.length > 0 ? passed / records.length : 0,
    interval: wilsonInterval(passed, records.length),
    tasks,
    tasksSolved,
    passAtK:
      minTrials > 1
        ? {
            k: minTrials,
            value:
              tasks.reduce((sum, task) => sum + passAtK(task.trials, task.passes, minTrials), 0) /
              tasks.length,
          }
        : null,
    passAllK:
      minTrials > 1
        ? {
            k: minTrials,
            value:
              tasks.reduce((sum, task) => sum + passAllK(task.trials, task.passes, minTrials), 0) /
              tasks.length,
          }
        : null,
    byFailureMode,
    byCategory,
    ...(bySplit ? { bySplit } : {}),
    costUsd: hasCost ? cost : null,
    costEstimated: records.some((record) => record.costEstimated === true),
    costPerSolvedTaskUsd: hasCost && passed > 0 ? cost / passed : null,
    tokens: hasTokens ? { input, output, cacheRead } : null,
    medianDurationMs: median(records.map((record) => record.durationMs)),
    tampered: records.filter((record) => record.tamperedTests.length > 0).length,
  };
}

export interface Comparison {
  base: RunSummary;
  next: RunSummary;
  /** Solved now, not before. */
  fixed: string[];
  /** Solved before, not now. */
  regressed: string[];
  /** Tasks in both runs. */
  shared: number;
  /** Pass-rate change on the shared tasks only (tasks in one run only would skew it). */
  passRateDelta: number;
  /** 95% paired-bootstrap interval for `passRateDelta` (over tasks); null under 2 shared tasks. */
  passRateDeltaInterval: { low: number; high: number } | null;
  pValue: number;
  /** The flips lean one way more than chance explains (exact McNemar, `alpha`). */
  significant: boolean;
  /** Which way the flips lean: `better` when more tasks were fixed than regressed. */
  direction: 'better' | 'worse' | 'same';
  /** Cost per solved attempt, next ÷ base, on the shared tasks. */
  costPerSolvedRatio: number | null;
  /** 95% paired-bootstrap interval for `costPerSolvedRatio` (over tasks); null when too few solved. */
  costPerSolvedRatioInterval: { low: number; high: number } | null;
  verdict: string;
}

export function compare(
  baseRecords: TrialRecord[],
  nextRecords: TrialRecord[],
  alpha = 0.05,
): Comparison {
  const base = summarize(baseRecords);
  const next = summarize(nextRecords);
  const before = new Map(base.tasks.map((task) => [task.taskId, task.solved]));
  const fixed: string[] = [];
  const regressed: string[] = [];
  const sharedIds = new Set<string>();
  for (const task of next.tasks) {
    const was = before.get(task.taskId);
    if (was === undefined) continue;
    sharedIds.add(task.taskId);
    if (task.solved && !was) fixed.push(task.taskId);
    if (!task.solved && was) regressed.push(task.taskId);
  }
  const shared = sharedIds.size;
  const sharedBase = summarize(baseRecords.filter((record) => sharedIds.has(record.taskId)));
  const sharedNext = summarize(nextRecords.filter((record) => sharedIds.has(record.taskId)));
  const pValue = mcnemarExact(fixed.length, regressed.length);
  const passRateDelta = sharedNext.passRate - sharedBase.passRate;
  const baseRates = new Map(
    sharedBase.tasks.map((task) => [task.taskId, task.passes / task.trials]),
  );
  const passRateDeltaInterval = bootstrapMeanDiff(
    sharedNext.tasks.map((task) => ({
      base: baseRates.get(task.taskId) ?? 0,
      next: task.passes / task.trials,
    })),
  );
  const costPerSolvedRatio =
    sharedBase.costPerSolvedTaskUsd && sharedNext.costPerSolvedTaskUsd
      ? sharedNext.costPerSolvedTaskUsd / sharedBase.costPerSolvedTaskUsd
      : null;
  const baseTasks = new Map(sharedBase.tasks.map((task) => [task.taskId, task]));
  const costPerSolvedRatioInterval =
    costPerSolvedRatio === null
      ? null
      : bootstrapCostRatio(
          sharedNext.tasks.map((task) => ({
            baseCost: baseTasks.get(task.taskId)?.costUsd ?? 0,
            basePasses: baseTasks.get(task.taskId)?.passes ?? 0,
            nextCost: task.costUsd ?? 0,
            nextPasses: task.passes,
          })),
        );
  const direction =
    fixed.length > regressed.length ? 'better' : fixed.length < regressed.length ? 'worse' : 'same';
  const significant = pValue < alpha && direction !== 'same';
  const signed = (value: number) => `${value >= 0 ? '+' : ''}${Math.round(value * 100)}`;
  const points = `${signed(passRateDelta)} pts pass rate${
    passRateDeltaInterval
      ? ` (95% CI ${signed(passRateDeltaInterval.low)}..${signed(passRateDeltaInterval.high)})`
      : ''
  }`;
  const costText = costPerSolvedRatio
    ? `, ${costPerSolvedRatio.toFixed(2)}× cost per solved task${
        costPerSolvedRatioInterval
          ? ` (95% CI ${costPerSolvedRatioInterval.low.toFixed(2)}..${costPerSolvedRatioInterval.high.toFixed(2)}×)`
          : ''
      }`
    : '';
  const flips = `${fixed.length} fixed, ${regressed.length} regressed`;
  const onShared =
    shared < base.tasks.length || shared < next.tasks.length ? ` on ${shared} shared tasks` : '';
  let verdict: string;
  if (shared === 0) verdict = 'The runs share no tasks: nothing to compare.';
  else if (significant) {
    verdict = `${direction === 'better' ? 'Better' : 'Worse'}: ${points}${onShared}${costText} (${flips}; p = ${pValue.toFixed(3)}).`;
  } else {
    verdict = `No significant difference: ${points}${onShared}${costText} (${flips}; p = ${pValue.toFixed(2)}). Run more tasks or trials to tell.`;
  }
  return {
    base,
    next,
    fixed,
    regressed,
    shared,
    passRateDelta,
    passRateDeltaInterval,
    pValue,
    significant,
    direction,
    costPerSolvedRatio,
    costPerSolvedRatioInterval,
    verdict,
  };
}

/** A run's records by variant, in the order the variants first appear. */
export function splitByVariant(records: TrialRecord[]): Map<string, TrialRecord[]> {
  const byVariant = new Map<string, TrialRecord[]>();
  for (const record of records) {
    const list = byVariant.get(record.variant) ?? [];
    list.push(record);
    byVariant.set(record.variant, list);
  }
  return byVariant;
}

/** Filter records to a split (`dev` or `holdout`), or keep all records for `'all'`. */
export function filterBySplit(
  records: TrialRecord[],
  split: 'all' | 'dev' | 'holdout',
): TrialRecord[] {
  if (split === 'all') return records;
  return records.filter((record) => record.split === split);
}

/** True when any record in the list is marked `holdout`. */
export function hasHoldoutTasks(records: TrialRecord[]): boolean {
  return records.some((record) => record.split === 'holdout');
}
