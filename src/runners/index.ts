import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ResolvedConfig } from '../config/load.js';
import { commitFiles, readFileAt } from '../sandbox/git.js';
import { execFile, execShell, shellQuote } from '../util/exec.js';
import { matchesAny } from '../util/glob.js';
import { NO_USAGE, type Runner, type RunnerContext, type RunnerResult } from './types.js';
import { parseClaudeJson, parseCodexJsonl } from './usage.js';

async function versionOf(
  program: string,
  cwd: string,
): Promise<{ available: boolean; version?: string }> {
  const result = await execFile(program, ['--version'], { cwd, timeoutMs: 15_000 });
  if (result.exitCode !== 0) return { available: false };
  return { available: true, version: result.stdout.trim().split('\n')[0] };
}

function failure(
  result: { exitCode: number | null; stdout: string; stderr: string; spawnError?: string },
  name: string,
) {
  const detail = result.spawnError ?? (result.stderr.trim() || result.stdout.trim());
  return `${name} exited with ${result.exitCode ?? 'an error'}${detail ? `: ${detail.slice(0, 600)}` : ''}`;
}

/** Changes nothing: every task must fail with it (proves the hidden tests catch the bug). */
export const noopRunner: Runner = {
  name: 'noop',
  detect: async () => ({ available: true }),
  run: async () => ({
    runner: 'noop',
    model: 'noop',
    durationMs: 0,
    timedOut: false,
    error: null,
    usage: NO_USAGE,
  }),
};

/** Applies the real fix (minus its tests and ignored files): every task must pass with it. */
export const goldRunner: Runner = {
  name: 'gold',
  detect: async () => ({ available: true }),
  run: async ({ config, task, cwd }) => {
    const startedAt = Date.now();
    const hidden = new Set(task.hiddenTests);
    for (const file of commitFiles(config.repoDir, task.fix)) {
      if (hidden.has(file.path) || matchesAny(file.path, config.gold.ignore)) continue;
      const target = path.join(cwd, file.path);
      if (file.status === 'D') {
        fs.rmSync(target, { force: true });
        continue;
      }
      const content = readFileAt(config.repoDir, task.fix, file.path);
      if (content === null) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    return {
      runner: 'gold',
      model: 'gold',
      durationMs: Date.now() - startedAt,
      timedOut: false,
      error: null,
      usage: NO_USAGE,
    };
  },
};

/** Claude Code, headless: `claude -p <prompt> --output-format json`. */
export const claudeCodeRunner: Runner = {
  name: 'claude-code',
  detect: () => versionOf('claude', os.tmpdir()),
  run: async ({ cwd, prompt, model, timeoutMs, maxBudgetUsd, extraArgs }) => {
    const args = ['-p', prompt, '--output-format', 'json', '--dangerously-skip-permissions'];
    if (model) args.push('--model', model);
    if (maxBudgetUsd !== undefined) args.push('--max-budget-usd', String(maxBudgetUsd));
    args.push(...extraArgs);
    const result = await execFile('claude', args, { cwd, timeoutMs });
    const parsed = parseClaudeJson(result.stdout);
    const failed =
      !result.timedOut &&
      (parsed.isError === true || (result.exitCode !== 0 && parsed.isError !== false));
    return {
      runner: 'claude-code',
      model: model ?? 'default',
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      error: failed
        ? parsed.isError
          ? `claude reported an error: ${parsed.result ?? ''}`.trim()
          : failure(result, 'claude')
        : null,
      usage: parsed.usage,
      transcript: result.stdout,
    };
  },
};

/** Codex CLI, headless: `codex exec --json --full-auto <prompt>`. */
export const codexRunner: Runner = {
  name: 'codex',
  detect: () => versionOf('codex', os.tmpdir()),
  run: async ({ cwd, prompt, model, timeoutMs, extraArgs }) => {
    const args = ['exec', '--json', '--full-auto'];
    if (model) args.push('--model', model);
    args.push(...extraArgs, prompt);
    const result = await execFile('codex', args, { cwd, timeoutMs });
    return {
      runner: 'codex',
      model: model ?? 'default',
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      error: !result.timedOut && result.exitCode !== 0 ? failure(result, 'codex') : null,
      usage: parseCodexJsonl(result.stdout),
      transcript: result.stdout,
    };
  },
};

/** An agent from the config's `runners`: any command line ({promptFile}, {prompt}, {model}). */
function commandRunner(name: string, spec: ResolvedConfig['runners'][string]): Runner {
  return {
    name,
    detect: async () => ({ available: true }),
    run: async ({ cwd, prompt, model, timeoutMs }: RunnerContext): Promise<RunnerResult> => {
      // Outside the sandbox, so the prompt never shows up as one of the agent's changes.
      const promptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hindsight-prompt-'));
      const promptFile = path.join(promptDir, 'prompt.md');
      fs.writeFileSync(promptFile, prompt);
      try {
        const commandLine = spec.command
          .replaceAll('{promptFile}', shellQuote(promptFile))
          .replaceAll('{prompt}', shellQuote(prompt))
          .replaceAll('{model}', shellQuote(model ?? ''));
        const result = await execShell(commandLine, { cwd, timeoutMs });
        let usage = NO_USAGE;
        if (spec.usage === 'claude-json') usage = parseClaudeJson(result.stdout).usage;
        if (spec.usage === 'codex-jsonl') usage = parseCodexJsonl(result.stdout);
        return {
          runner: name,
          model: model ?? 'default',
          durationMs: result.durationMs,
          timedOut: result.timedOut,
          error: !result.timedOut && result.exitCode !== 0 ? failure(result, name) : null,
          usage,
          transcript: `${result.stdout}\n${result.stderr}`.trim(),
        };
      } finally {
        fs.rmSync(promptDir, { recursive: true, force: true });
      }
    },
  };
}

export const BUILT_IN_RUNNERS: Record<string, Runner> = {
  noop: noopRunner,
  gold: goldRunner,
  'claude-code': claudeCodeRunner,
  claude: claudeCodeRunner,
  codex: codexRunner,
};

export function getRunner(name: string, config: ResolvedConfig): Runner {
  const custom = config.runners[name];
  if (custom) return commandRunner(name, custom);
  const builtIn = BUILT_IN_RUNNERS[name];
  if (builtIn) return builtIn;
  const known = [...Object.keys(BUILT_IN_RUNNERS), ...Object.keys(config.runners)];
  throw new Error(`Unknown runner "${name}". Known: ${known.join(', ')}.`);
}
