import { z } from 'zod';

/** Test files, in JS/TS, Python and Go, by the usual naming conventions. */
export const DEFAULT_TEST_FILES = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/__tests__/**',
  '**/test_*.py',
  '**/*_test.py',
  '**/*_test.go',
];

const Matrix = z.record(z.string(), z.array(z.string()).min(1));

export const CheckSchema = z.object({
  /** Shown in reports ("typecheck", "hidden-tests"). */
  name: z.string().min(1),
  /**
   * Shell command run in the sandbox. Placeholders, each expanded to shell-quoted paths:
   * {hiddenTests}, {regressionTests}, {changedFiles}, and their folders {hiddenTestDirs},
   * {regressionTestDirs}, {changedDirs} (for `go test ./dir`); and {taskId}.
   * A check whose path placeholder has nothing to expand to is skipped.
   */
  run: z.string().min(1),
  /** The failure mode reported when this check fails ("compile", "lint", "hidden_test_fail"…). */
  failureMode: z.string().min(1),
  timeoutSec: z.number().positive().default(600),
  /** Run once per combination (e.g. { DESIGN: ['a', 'b'] }); a task's own matrix overrides it. */
  matrix: Matrix.optional(),
  /** Which changed files {changedFiles}/{changedDirs} list (globs); all when unset. */
  changedFiles: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});

export const ConfigSchema = z.object({
  /** The repository whose history the tasks come from, relative to the config file. */
  repo: z.string().default('.'),
  tasks: z.string().default('bench/tasks.json'),
  results: z.string().default('bench/results'),
  /** Globs `task add` uses to propose hidden tests from a commit. */
  testFiles: z.array(z.string()).default(DEFAULT_TEST_FILES),
  sandbox: z
    .object({
      /** Where sandboxes are created (default: the OS temp folder). */
      root: z.string().optional(),
      deps: z
        .object({
          /**
           * clone: copy `paths` from the working repo (copy-on-write where the disk supports it);
           * install: run `install` in each sandbox; none: nothing to prepare.
           */
          strategy: z.enum(['clone', 'install', 'none']).default('none'),
          paths: z.array(z.string()).default(['node_modules']),
          install: z.string().optional(),
        })
        .prefault({}),
      /** Untracked files the checks need, copied from the working repo (e.g. ".env.test"). */
      copy: z.array(z.string()).default([]),
      /** The rules file a variant can replace (AGENTS.md, CLAUDE.md, .cursorrules…). */
      rulesFile: z.string().default('AGENTS.md'),
      /** Files restored from the task's start before grading (test config the agent must not change). */
      protect: z.array(z.string()).default([]),
      /**
       * Run the checks, and `deps.install`, in a throwaway Docker container: the agent's code runs
       * there when the tests do, with no network, limited CPU and memory, and none of your
       * environment variables. The agent itself still runs on your machine.
       */
      container: z
        .object({
          /** The image, with what the checks need ("node:22-bookworm", "python:3.12-slim"). */
          image: z.string().min(1),
          /** The checks' network: none (default), bridge or host. */
          network: z.enum(['none', 'bridge', 'host']).default('none'),
          /** The install command's network: it usually needs one to fetch packages. */
          installNetwork: z.enum(['none', 'bridge', 'host']).default('bridge'),
          /** CPUs per container (`docker run --cpus`). */
          cpus: z.number().positive().optional(),
          /** Memory per container (`docker run --memory`): "2g", "512m". */
          memory: z
            .string()
            .regex(/^\d+[bkmg]?$/i, 'like "2g" or "512m"')
            .optional(),
        })
        .optional(),
    })
    .prefault({}),
  prompt: z
    .object({
      /** A template file: {{title}}, {{prompt}}, {{taskId}}, {{rulesFile}}. */
      template: z.string().optional(),
    })
    .prefault({}),
  checks: z.array(CheckSchema).min(1),
  gold: z
    .object({
      /** Files of the real fix the gold runner leaves out (docs, browser tests…). */
      ignore: z.array(z.string()).default([]),
    })
    .prefault({}),
  /** An agent that edits a hidden test: reported either way; `fail` also fails the task. */
  onTamper: z.enum(['warn', 'fail']).default('warn'),
  /**
   * USD per million tokens by model (the `--model` value, or "default"), to estimate the cost of
   * agents that report tokens but not cost (Codex). Estimates are marked as such in reports.
   */
  prices: z
    .record(
      z.string(),
      z.object({
        input: z.number().nonnegative(),
        output: z.number().nonnegative(),
        cacheRead: z.number().nonnegative().optional(),
        cacheWrite: z.number().nonnegative().optional(),
      }),
    )
    .default({}),
  /** Your own agents: `hindsight run --runner <name>`. */
  runners: z
    .record(
      z.string(),
      z.object({
        /** Shell command; {promptFile}, {prompt} and {model} are replaced. */
        command: z.string().min(1),
        usage: z.enum(['none', 'claude-json', 'codex-jsonl']).default('none'),
      }),
    )
    .default({}),
});

export type Check = z.output<typeof CheckSchema>;
export type CheckInput = z.input<typeof CheckSchema>;
export type Config = z.output<typeof ConfigSchema>;
export type ConfigInput = z.input<typeof ConfigSchema>;

/** Typed config for `hindsight.config.ts`. */
export function defineConfig(config: ConfigInput): ConfigInput {
  return config;
}
