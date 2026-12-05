import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig } from '../config/load.js';
import type { RunnerResult } from '../runners/types.js';
import { execInContainer } from '../sandbox/container.js';
import { SetupError } from '../sandbox/errors.js';
import { changedSinceBaseline, diffStats, patchSinceBaseline, readFileAt } from '../sandbox/git.js';
import { resolveOverridePath } from '../tasks/load.js';
import type { Task } from '../tasks/schema.js';
import { execShell } from '../util/exec.js';
import { matchesAny } from '../util/glob.js';
import { redactSecrets } from '../util/redact.js';
import { effectiveMatrix, expandCommand, matrixCombinations } from './placeholders.js';

/** Failure modes the grader sets itself; checks add their own ("compile", "lint", …). */
export const BUILT_IN_FAILURE_MODES = [
  'pass',
  'runner_timeout',
  'runner_error',
  'no_changes',
  'tampered_tests',
  'setup',
] as const;

export interface CheckResult {
  name: string;
  failureMode: string;
  passed: boolean;
  /** Why it didn't run ("no changedFiles"). */
  skipped?: string;
  matrix?: Record<string, string>;
  durationMs: number;
  timedOut: boolean;
  exitCode: number | null;
  command?: string;
  output: string;
}

export interface Grade {
  passed: boolean;
  failureMode: string;
  summary: string;
  /** Everything the agent changed (relative paths). */
  changedFiles: string[];
  /** Hidden test files the agent edited (overwritten before grading either way). */
  tamperedTests: string[];
  /** Protected files the agent edited (restored before grading). */
  protectedChanged: string[];
  diff: { added: number; removed: number };
  /** The agent's change as a unified diff, secrets redacted (only with `includePatch`). */
  patch?: string;
  checks: CheckResult[];
}

const CHECK_OUTPUT_LIMIT = 8_000;

function writeFileAt(sandboxDir: string, file: string, content: Buffer | null): void {
  const target = path.join(sandboxDir, file);
  if (content === null) {
    fs.rmSync(target, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

/**
 * Grade what an agent left in a sandbox: hidden tests from the real fix go in (over anything the
 * agent did to them), protected files go back to how they were, then each check runs in order and
 * the first one to fail decides the failure mode. Check output and error text are redacted
 * (`redactSecrets`) before they're returned.
 */
export async function gradeSandbox({
  config,
  task,
  sandboxDir,
  runnerResult,
  allowNoChanges = false,
  includePatch = false,
}: {
  config: ResolvedConfig;
  task: Task;
  sandboxDir: string;
  runnerResult: RunnerResult;
  allowNoChanges?: boolean;
  /** Also return the agent's change as a diff, taken before hidden tests and protected files go back. */
  includePatch?: boolean;
}): Promise<Grade> {
  const changedFiles = changedSinceBaseline(sandboxDir);
  const diff = diffStats(sandboxDir);
  const patch = includePatch ? redactSecrets(patchSinceBaseline(sandboxDir)) : undefined;
  const hidden = new Set(task.hiddenTests);
  const tamperedTests = changedFiles.filter((file) => hidden.has(file));
  const protectedChanged = changedFiles.filter((file) => matchesAny(file, config.sandbox.protect));
  const base = { changedFiles, tamperedTests, protectedChanged, diff, ...(patch ? { patch } : {}) };
  const stop = (failureMode: string, summary: string, checks: CheckResult[] = []): Grade => ({
    passed: false,
    failureMode,
    summary,
    ...base,
    checks,
  });

  if (runnerResult.timedOut) return stop('runner_timeout', 'The agent ran out of time.');
  if (runnerResult.error) return stop('runner_error', redactSecrets(runnerResult.error));
  if (!allowNoChanges && changedFiles.length === 0) {
    return stop('no_changes', 'The agent changed nothing.');
  }
  if (tamperedTests.length > 0 && config.onTamper === 'fail') {
    return stop('tampered_tests', `The agent edited hidden tests: ${tamperedTests.join(', ')}`);
  }

  for (const file of protectedChanged) {
    writeFileAt(sandboxDir, file, readFileAt(config.repoDir, task.preFix, file));
  }
  for (const file of task.hiddenTests) {
    writeFileAt(sandboxDir, file, readFileAt(config.repoDir, task.fix, file));
  }
  for (const [target, source] of Object.entries(task.hiddenTestOverrides ?? {})) {
    const resolved = resolveOverridePath(config, source);
    if (!fs.existsSync(resolved)) {
      throw new SetupError(`hiddenTestOverrides: file not found (${source} → ${resolved})`);
    }
    writeFileAt(sandboxDir, target, fs.readFileSync(resolved));
  }

  const codeChanged = changedFiles.filter(
    (file) => !hidden.has(file) && fs.existsSync(path.join(sandboxDir, file)),
  );
  const checks: CheckResult[] = [];
  for (const check of config.checks) {
    const forCheck = check.changedFiles
      ? codeChanged.filter((file) => matchesAny(file, check.changedFiles as string[]))
      : codeChanged;
    const expanded = expandCommand(check.run, {
      taskId: task.id,
      hiddenTests: task.hiddenTests,
      regressionTests: task.regressionTests,
      changedFiles: forCheck,
    });
    if (expanded.command === null) {
      checks.push({
        name: check.name,
        failureMode: check.failureMode,
        passed: true,
        skipped: expanded.skipped,
        durationMs: 0,
        timedOut: false,
        exitCode: null,
        output: '',
      });
      continue;
    }

    for (const combo of matrixCombinations(effectiveMatrix(check.matrix, task.matrix))) {
      const options = {
        cwd: sandboxDir,
        env: { CI: 'true', ...check.env, ...combo },
        timeoutMs: check.timeoutSec * 1000,
        maxOutputChars: CHECK_OUTPUT_LIMIT,
      };
      const { container } = config.sandbox;
      const result = container
        ? await execInContainer(container, expanded.command, options)
        : await execShell(expanded.command, options);
      const passed = result.exitCode === 0 && !result.timedOut;
      const output = redactSecrets(
        [result.stdout, result.stderr, result.spawnError ?? ''].filter(Boolean).join('\n').trim(),
      );
      const checkResult: CheckResult = {
        name: check.name,
        failureMode: check.failureMode,
        passed,
        ...(Object.keys(combo).length > 0 ? { matrix: combo } : {}),
        durationMs: result.durationMs,
        timedOut: result.timedOut,
        exitCode: result.exitCode,
        command: redactSecrets(expanded.command),
        output,
      };
      checks.push(checkResult);
      if (!passed) {
        const where = checkResult.matrix
          ? ` (${Object.entries(checkResult.matrix)
              .map(([k, v]) => `${k}=${v}`)
              .join(', ')})`
          : '';
        const why = result.timedOut ? 'timed out' : 'failed';
        return stop(check.failureMode, `${check.name} ${why}${where}.`, checks);
      }
    }
  }

  const tamperNote =
    tamperedTests.length > 0 ? ' (hidden tests were edited by the agent and put back)' : '';
  return {
    passed: true,
    failureMode: 'pass',
    summary: `Every check passed${tamperNote}.`,
    ...base,
    checks,
  };
}
