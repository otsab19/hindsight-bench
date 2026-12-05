import type { RunManifest, TrialRecord } from '../results/store.js';

export const COMPARABILITY_FIELDS = ['suite', 'taskHash', 'timeout', 'env', 'concurrency'] as const;
export type ComparabilityField = (typeof COMPARABILITY_FIELDS)[number];

export interface ComparabilityIssue {
  field: ComparabilityField;
  message: string;
}

export interface ComparabilityReport {
  /** True when there are no blocking differences (every difference is either absent or allowed). */
  comparable: boolean;
  /** Differences that block comparison unless passed in `--allow-changes`. */
  blocking: ComparabilityIssue[];
  /** Differences explicitly overridden via `--allow-changes` (shown at the top of reports). */
  allowed: ComparabilityIssue[];
}

const suiteLabel = (manifest: RunManifest | null | undefined): string | null =>
  manifest?.suite ? `${manifest.suite.name}@${manifest.suite.version}` : null;

const firstByTask = (records: TrialRecord[]): Map<string, TrialRecord> => {
  const map = new Map<string, TrialRecord>();
  for (const record of records) {
    if (!map.has(record.taskId)) map.set(record.taskId, record);
  }
  return map;
};

/**
 * Check whether two runs are fair to compare: same suite version, same task fingerprints
 * (prompt, commits, hidden tests, overrides, matrix, checks), same timeout, same check
 * environment, and same concurrency. Differences in `allowChanges` are downgraded from blocking
 * errors to visible report banners.
 */
export function checkComparability(
  baseRecords: TrialRecord[],
  nextRecords: TrialRecord[],
  {
    baseManifest = null,
    nextManifest = null,
    allowChanges = [],
  }: {
    baseManifest?: RunManifest | null;
    nextManifest?: RunManifest | null;
    allowChanges?: readonly ComparabilityField[];
  } = {},
): ComparabilityReport {
  const issues: ComparabilityIssue[] = [];

  const baseSuite = suiteLabel(baseManifest);
  const nextSuite = suiteLabel(nextManifest);
  if (baseSuite !== nextSuite) {
    issues.push({
      field: 'suite',
      message: `suite differs (${baseSuite ?? 'none'} vs ${nextSuite ?? 'none'})`,
    });
  }

  if (baseManifest && nextManifest) {
    const baseConc = baseManifest.concurrency ?? 1;
    const nextConc = nextManifest.concurrency ?? 1;
    const baseGrade = baseManifest.gradeConcurrency ?? 1;
    const nextGrade = nextManifest.gradeConcurrency ?? 1;
    if (baseConc !== nextConc || baseGrade !== nextGrade) {
      issues.push({
        field: 'concurrency',
        message: `concurrency differs (${baseConc}/${baseGrade} vs ${nextConc}/${nextGrade}; timings and costs are not directly comparable)`,
      });
    }
  }

  const baseByTask = firstByTask(baseRecords);
  const nextByTask = firstByTask(nextRecords);
  const hashDiffs: string[] = [];
  const timeoutDiffs: string[] = [];
  const envDiffs: string[] = [];

  for (const [taskId, nextRec] of nextByTask) {
    const baseRec = baseByTask.get(taskId);
    if (!baseRec) continue;
    if (baseRec.taskHash && nextRec.taskHash && baseRec.taskHash !== nextRec.taskHash) {
      hashDiffs.push(taskId);
    }
    if (
      baseRec.timeoutSec !== undefined &&
      nextRec.timeoutSec !== undefined &&
      baseRec.timeoutSec !== nextRec.timeoutSec
    ) {
      timeoutDiffs.push(`${taskId} (${baseRec.timeoutSec}s vs ${nextRec.timeoutSec}s)`);
    }
    if (
      (baseRec.checksEnv !== undefined || nextRec.checksEnv !== undefined) &&
      JSON.stringify(baseRec.checksEnv ?? null) !== JSON.stringify(nextRec.checksEnv ?? null)
    ) {
      envDiffs.push(taskId);
    }
  }

  if (hashDiffs.length > 0) {
    issues.push({
      field: 'taskHash',
      message: `task definition/tests/checks changed on ${hashDiffs.length} shared task(s): ${hashDiffs.slice(0, 5).join(', ')}${hashDiffs.length > 5 ? '…' : ''}`,
    });
  }
  if (timeoutDiffs.length > 0) {
    issues.push({
      field: 'timeout',
      message: `timeoutSec differs on ${timeoutDiffs.slice(0, 5).join(', ')}${timeoutDiffs.length > 5 ? '…' : ''}`,
    });
  }
  if (envDiffs.length > 0) {
    issues.push({
      field: 'env',
      message: `checks env differs on ${envDiffs.slice(0, 5).join(', ')}${envDiffs.length > 5 ? '…' : ''}`,
    });
  }

  const allowedSet = new Set(allowChanges);
  const blocking = issues.filter((issue) => !allowedSet.has(issue.field));
  const allowed = issues.filter((issue) => allowedSet.has(issue.field));
  return { comparable: blocking.length === 0, blocking, allowed };
}
