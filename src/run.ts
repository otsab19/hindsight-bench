import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ResolvedConfig } from './config/load.js';
import { gradeSandbox } from './grade/index.js';
import { buildPrompt } from './prompt.js';
import {
  appendRecord,
  type RunManifest,
  type TrialRecord,
  writeManifest,
} from './results/store.js';
import { getRunner } from './runners/index.js';
import { NO_USAGE, type RunnerResult, type Usage } from './runners/types.js';
import { estimateCost } from './runners/usage.js';
import { prepareImage } from './sandbox/container.js';
import { commitFiles, headCommit } from './sandbox/git.js';
import { createSandbox, type Sandbox, SetupError } from './sandbox/index.js';
import type { Task } from './tasks/schema.js';
import { matchesAny } from './util/glob.js';
import { mapPool } from './util/pool.js';
import { redactSecrets } from './util/redact.js';
import { VERSION } from './version.js';

export interface Variant {
  /** Shown in reports; defaults to "runner (model)". */
  name?: string;
  runner: string;
  model?: string;
  /** A rules file to put in every sandbox instead of the one at the task's commit. */
  rules?: string | null;
  extraArgs?: string[];
  maxBudgetUsd?: number;
}

export interface RunOptions {
  config: ResolvedConfig;
  tasks: Task[];
  variants: Variant[];
  trials?: number;
  /**
   * How many tasks run at once (default 1), so at most this many agents. Checks that use a fixed
   * port, a shared database or a shared cache can clash, and timings get noisier under load.
   */
  concurrency?: number;
  /** Per-task agent time limit (a task's own `timeoutSec` wins). */
  timeoutSec?: number;
  runId?: string;
  keepSandboxes?: boolean;
  /** Write each agent's change as a .diff beside its transcript (results hold no code otherwise). */
  includeDiffs?: boolean;
  /** For gold/noop: grade even when nothing changed. */
  allowNoChanges?: boolean;
  onTrial?: (record: TrialRecord, position: { done: number; total: number }) => void;
  onStart?: (info: {
    task: Task;
    variant: string;
    trial: number;
    done: number;
    total: number;
  }) => void;
}

export interface RunOutput {
  runId: string;
  jsonlPath: string;
  manifestPath: string;
  records: TrialRecord[];
}

/** A variant's name in results: its own, or "runner (model) + rules file". */
export function variantName(variant: Variant): string {
  if (variant.name) return variant.name;
  const model = variant.model ? ` (${variant.model})` : '';
  const rules = variant.rules ? ` + ${path.basename(variant.rules)}` : '';
  return `${variant.runner}${model}${rules}`;
}

function hashFile(file: string | null | undefined): string | null {
  if (!file || !fs.existsSync(file)) return null;
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12);
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function defaultRunId(variants: Variant[]): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${stamp}-${slug(variants.map(variantName).join('-vs-')).slice(0, 60)}`;
}

/** How the agent's change compares with the real fix's files. */
function scopeOf(config: ResolvedConfig, task: Task, changedFiles: string[]): TrialRecord['scope'] {
  const hidden = new Set(task.hiddenTests);
  const gold = new Set(
    commitFiles(config.repoDir, task.fix)
      .map((file) => file.path)
      .filter((file) => !hidden.has(file) && !matchesAny(file, config.gold.ignore)),
  );
  const code = changedFiles.filter((file) => !hidden.has(file));
  return {
    goldFiles: gold.size,
    touchedGoldFiles: code.filter((file) => gold.has(file)).length,
    extraFiles: code.filter((file) => !gold.has(file)).length,
  };
}

/** The agent's usage, with a cost estimated from the config's prices when it reported none. */
function withCost(
  config: ResolvedConfig,
  result: RunnerResult,
): { usage: Usage; estimated: boolean } {
  const price = config.prices[result.model];
  if (result.usage.costUsd !== null || !price) return { usage: result.usage, estimated: false };
  const costUsd = estimateCost(result.usage, price);
  return costUsd === null
    ? { usage: result.usage, estimated: false }
    : { usage: { ...result.usage, costUsd }, estimated: true };
}

/** Run every task × variant × trial, writing each result as it lands (a crash loses nothing). */
export async function runBench(options: RunOptions): Promise<RunOutput> {
  const { config, tasks, variants } = options;
  const trials = Math.max(1, options.trials ?? 1);
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
  const runId = options.runId ?? defaultRunId(variants);
  const jsonlPath = path.join(config.resultsDir, `${runId}.jsonl`);
  const manifestPath = path.join(config.resultsDir, `${runId}.manifest.json`);
  const transcriptsDir = path.join(config.resultsDir, runId);
  if (fs.existsSync(jsonlPath))
    throw new SetupError(`${jsonlPath} already exists: pick another --run-id.`);

  const names = variants.map(variantName);
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated)
    throw new SetupError(`Two variants are both called "${repeated}": give them names.`);
  const runners = variants.map((variant) => {
    try {
      return getRunner(variant.runner, config);
    } catch (error) {
      throw new SetupError((error as Error).message);
    }
  });
  const detected = await Promise.all(runners.map((runner) => runner.detect()));
  detected.forEach((found, index) => {
    if (!found.available) {
      throw new SetupError(
        `The "${runners[index]?.name}" agent isn't installed (or isn't on PATH).`,
      );
    }
  });
  for (const variant of variants) {
    if (variant.rules && !fs.existsSync(variant.rules))
      throw new SetupError(`Rules file not found: ${variant.rules}`);
  }
  // Before any agent starts: no Docker, or no image, would fail every attempt.
  const { container } = config.sandbox;
  const imageId = container ? prepareImage(container) : null;

  const manifest: RunManifest = {
    runId,
    startedAt: new Date().toISOString(),
    tool: { name: 'hindsight-bench', version: VERSION },
    node: process.version,
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    repoHead: headCommit(config.repoDir),
    configPath: config.configPath,
    configHash: hashFile(config.configPath) ?? '',
    trials,
    ...(concurrency > 1 ? { concurrency } : {}),
    ...(container && imageId
      ? {
          container: {
            image: container.image,
            imageId,
            network: container.network,
            ...(container.cpus !== undefined ? { cpus: container.cpus } : {}),
            ...(container.memory ? { memory: container.memory } : {}),
          },
        }
      : {}),
    taskIds: tasks.map((task) => task.id),
    variants: variants.map((variant, index) => ({
      name: variantName(variant),
      runner: variant.runner,
      ...(variant.model ? { model: variant.model } : {}),
      rules: variant.rules ?? null,
      rulesHash: hashFile(variant.rules),
      ...(detected[index]?.version ? { runnerVersion: detected[index]?.version } : {}),
    })),
  };
  writeManifest(manifestPath, manifest);

  const total = tasks.length * variants.length * trials;
  let done = 0;
  // Tasks run side by side; one task's variants and trials run one after another, so they share
  // conditions, and every task starts with the first variant (the baseline comes first in the JSONL).
  const perTask = await mapPool(tasks, concurrency, async (task) => {
    const taskRecords: TrialRecord[] = [];
    for (const [index, variant] of variants.entries()) {
      const runner = runners[index];
      if (!runner) continue;
      for (let trial = 1; trial <= trials; trial += 1) {
        const name = variantName(variant);
        options.onStart?.({ task, variant: name, trial, done, total });
        const startedAt = new Date().toISOString();
        const base = {
          runId,
          taskId: task.id,
          title: task.title,
          category: task.category,
          variant: name,
          trial,
          startedAt,
        };
        let record: TrialRecord;
        let sandbox: Sandbox | null = null;
        try {
          sandbox = await createSandbox({ config, task, rulesPath: variant.rules ?? null });
          const timeoutMs = (task.timeoutSec ?? options.timeoutSec ?? 600) * 1000;
          const runnerResult: RunnerResult = await runner.run({
            config,
            task,
            cwd: sandbox.dir,
            prompt: buildPrompt(config, task, sandbox.dir),
            ...(variant.model ? { model: variant.model } : {}),
            timeoutMs,
            ...(variant.maxBudgetUsd !== undefined ? { maxBudgetUsd: variant.maxBudgetUsd } : {}),
            extraArgs: variant.extraArgs ?? [],
          });
          const fileBase = path.join(transcriptsDir, `${task.id}.${slug(name)}.${trial}`);
          let transcriptPath: string | undefined;
          if (runnerResult.transcript?.trim()) {
            fs.mkdirSync(transcriptsDir, { recursive: true });
            transcriptPath = `${fileBase}.txt`;
            fs.writeFileSync(transcriptPath, redactSecrets(runnerResult.transcript));
          }
          const cost = withCost(config, runnerResult);
          const gradeStartedAt = Date.now();
          const grade = await gradeSandbox({
            config,
            task,
            sandboxDir: sandbox.dir,
            runnerResult,
            allowNoChanges: options.allowNoChanges ?? false,
            includePatch: options.includeDiffs ?? false,
          });
          let diffPath: string | undefined;
          if (grade.patch) {
            fs.mkdirSync(transcriptsDir, { recursive: true });
            diffPath = `${fileBase}.diff`;
            fs.writeFileSync(diffPath, grade.patch);
          }
          record = {
            ...base,
            runner: runnerResult.runner,
            model: runnerResult.model,
            passed: grade.passed,
            failureMode: grade.failureMode,
            summary: grade.summary,
            durationMs: runnerResult.durationMs,
            gradeDurationMs: Date.now() - gradeStartedAt,
            usage: cost.usage,
            ...(cost.estimated ? { costEstimated: true } : {}),
            changedFiles: grade.changedFiles,
            diff: grade.diff,
            tamperedTests: grade.tamperedTests,
            protectedChanged: grade.protectedChanged,
            scope: scopeOf(config, task, grade.changedFiles),
            // Output is kept for the check that failed only: enough to see why, small files.
            checks: grade.checks.map((check) => (check.passed ? { ...check, output: '' } : check)),
            ...(transcriptPath
              ? { transcriptPath: path.relative(config.resultsDir, transcriptPath) }
              : {}),
            ...(diffPath ? { diffPath: path.relative(config.resultsDir, diffPath) } : {}),
          };
        } catch (error) {
          const isSetup = error instanceof SetupError;
          record = {
            ...base,
            runner: variant.runner,
            model: variant.model ?? 'default',
            passed: false,
            failureMode: isSetup ? 'setup' : 'runner_error',
            summary: redactSecrets((error as Error).message).slice(0, 1000),
            durationMs: 0,
            gradeDurationMs: 0,
            usage: NO_USAGE,
            changedFiles: [],
            diff: { added: 0, removed: 0 },
            tamperedTests: [],
            protectedChanged: [],
            scope: { goldFiles: 0, touchedGoldFiles: 0, extraFiles: 0 },
            checks: [],
          };
        } finally {
          if (options.keepSandboxes) sandbox?.keep();
          else sandbox?.remove();
        }
        if (options.keepSandboxes && sandbox) record.summary += ` [sandbox: ${sandbox.dir}]`;
        appendRecord(jsonlPath, record);
        taskRecords.push(record);
        done += 1;
        options.onTrial?.(record, { done, total });
      }
    }
    return taskRecords;
  });
  const records = perTask.flat();

  writeManifest(manifestPath, { ...manifest, finishedAt: new Date().toISOString() });
  return { runId, jsonlPath, manifestPath, records };
}
