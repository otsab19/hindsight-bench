import fs from 'node:fs';
import path from 'node:path';
import type { CheckResult } from '../grade/index.js';
import type { Usage } from '../runners/types.js';
import type { Suite } from '../tasks/schema.js';

/** One agent attempt at one task: a line of a run's JSONL file. */
export interface TrialRecord {
  runId: string;
  taskId: string;
  title: string;
  category: string;
  variant: string;
  runner: string;
  model: string;
  trial: number;
  passed: boolean;
  failureMode: string;
  summary: string;
  startedAt: string;
  /** The agent's own time. */
  durationMs: number;
  gradeDurationMs: number;
  usage: Usage;
  /** usage.costUsd was estimated from tokens and the config's `prices`, not reported by the agent. */
  costEstimated?: boolean;
  changedFiles: string[];
  diff: { added: number; removed: number };
  tamperedTests: string[];
  protectedChanged: string[];
  /** How the change compares with the real fix's files (tests and ignored files left out). */
  scope: { goldFiles: number; touchedGoldFiles: number; extraFiles: number };
  checks: CheckResult[];
  /** The agent's output, secrets redacted (relative to the results folder). */
  transcriptPath?: string;
  /** The agent's change as a unified diff, with `--include-diffs` (relative to the results folder). */
  diffPath?: string;
  /** Deterministic fingerprint of the task (prompt, commits, hidden tests, overrides, matrix, checks). */
  taskHash?: string;
  /** Effective per-attempt agent timeout in seconds. */
  timeoutSec?: number;
  /** Configured check environment variables (per check name, redacted). */
  checksEnv?: Record<string, Record<string, string>>;
  /** Task split (`dev` or `holdout`), when set on the task. */
  split?: 'dev' | 'holdout';
}

export interface RunManifest {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  tool: { name: string; version: string };
  node: string;
  platform: string;
  repoHead: string | null;
  configPath: string;
  configHash: string;
  /** Name and version of the tasks suite, when set in the tasks file. */
  suite?: Suite;
  trials: number;
  /** Tasks run at once, when more than one (timings are noisier then). */
  concurrency?: number;
  /** Checks graded at once, when configured alongside concurrency. */
  gradeConcurrency?: number;
  /** Redacted task prompts as run, so `task lint --since` can detect post-failure edits. */
  prompts?: Record<string, string>;
  /** Where the checks ran, with `sandbox.container`: the image as configured and its id. */
  container?: {
    image: string;
    imageId: string;
    network: string;
    cpus?: number;
    memory?: string;
  };
  taskIds: string[];
  variants: Array<{
    name: string;
    runner: string;
    model?: string;
    rules?: string | null;
    rulesHash?: string | null;
    runnerVersion?: string;
  }>;
}

export class ResultsError extends Error {
  override name = 'ResultsError';
}

export function appendRecord(jsonlPath: string, record: TrialRecord): void {
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  fs.appendFileSync(jsonlPath, `${JSON.stringify(record)}\n`);
}

export function readRecords(jsonlPath: string): TrialRecord[] {
  if (!fs.existsSync(jsonlPath)) {
    throw new ResultsError(`Results file not found: ${jsonlPath}`);
  }
  return fs
    .readFileSync(jsonlPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line, index) => {
      try {
        return JSON.parse(line) as TrialRecord;
      } catch {
        throw new ResultsError(`${jsonlPath}: line ${index + 1} is not JSON.`);
      }
    });
}

export function writeManifest(manifestPath: string, manifest: RunManifest): void {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Read a run's `.manifest.json` (given either the `.jsonl` or `.manifest.json` path), or null if absent. */
export function readManifest(jsonlOrManifestPath: string): RunManifest | null {
  const manifestPath = jsonlOrManifestPath.endsWith('.manifest.json')
    ? jsonlOrManifestPath
    : jsonlOrManifestPath.replace(/\.jsonl$/, '.manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as RunManifest;
  } catch {
    throw new ResultsError(`${manifestPath} is not valid JSON.`);
  }
}
