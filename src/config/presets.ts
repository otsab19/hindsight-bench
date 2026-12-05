import type { CheckInput } from './schema.js';

type Matrix = Record<string, string[]>;
interface TestOptions {
  /** Which tests: the task's hidden tests (default) or its regression tests. */
  tests?: 'hidden' | 'regression';
  /** Extra command-line arguments. */
  args?: string;
  matrix?: Matrix;
  timeoutSec?: number;
}

const JS_FILES = ['*.js', '*.jsx', '*.ts', '*.tsx', '*.mjs', '*.cjs', '*.mts', '*.cts'];

/** Pinned locale/timezone for test checks so results don't depend on the host machine's clock or locale. */
export const DEFAULT_CHECK_ENV: Record<string, string> = {
  TZ: 'UTC',
  LANG: 'en_US.UTF-8',
};

function testCheck(
  name: string,
  command: (placeholder: string) => string,
  options: TestOptions = {},
): CheckInput {
  const regression = options.tests === 'regression';
  return {
    name: regression ? `${name}-regression` : name,
    run: command(regression ? '{regressionTests}' : '{hiddenTests}'),
    failureMode: regression ? 'regression' : 'hidden_test_fail',
    env: { ...DEFAULT_CHECK_ENV },
    ...(options.matrix ? { matrix: options.matrix } : {}),
    ...(options.timeoutSec ? { timeoutSec: options.timeoutSec } : {}),
  };
}

const withArgs = (args?: string) => (args ? ` ${args}` : '');

/**
 * Ready-made checks. Each is a plain object, so it can be spread and changed:
 * `{ ...presets.jest(), timeoutSec: 900 }`.
 */
export const presets = {
  // ── JavaScript / TypeScript ──────────────────────────────────────────────────────────────────
  /** `tsc --noEmit` (or your own typecheck script). */
  typescript: (options: { command?: string; timeoutSec?: number } = {}): CheckInput => ({
    name: 'typecheck',
    run: options.command ?? 'npx tsc --noEmit',
    failureMode: 'compile',
    ...(options.timeoutSec ? { timeoutSec: options.timeoutSec } : {}),
  }),
  /** ESLint on the files the agent changed. */
  eslint: (options: { maxWarnings?: number; args?: string } = {}): CheckInput => ({
    name: 'lint',
    run: `npx eslint --max-warnings=${options.maxWarnings ?? 0}${withArgs(options.args)} {changedFiles}`,
    failureMode: 'lint',
    changedFiles: JS_FILES,
  }),
  jest: (options: TestOptions = {}) =>
    testCheck('jest', (tests) => `npx jest --runInBand${withArgs(options.args)} ${tests}`, options),
  vitest: (options: TestOptions = {}) =>
    testCheck('vitest', (tests) => `npx vitest run${withArgs(options.args)} ${tests}`, options),
  nodeTest: (options: TestOptions = {}) =>
    testCheck('node-test', (tests) => `node --test${withArgs(options.args)} ${tests}`, options),

  // ── Python ───────────────────────────────────────────────────────────────────────────────────
  /** Every Python file still compiles. */
  pythonCompile: (options: { python?: string } = {}): CheckInput => ({
    name: 'compile',
    run: `${options.python ?? 'python3'} -m compileall -q .`,
    failureMode: 'compile',
  }),
  /** Ruff on the Python files the agent changed. */
  ruff: (options: { args?: string } = {}): CheckInput => ({
    name: 'lint',
    run: `ruff check${withArgs(options.args)} {changedFiles}`,
    failureMode: 'lint',
    changedFiles: ['*.py'],
  }),
  pytest: (options: TestOptions & { python?: string } = {}) =>
    testCheck(
      'pytest',
      (tests) => `${options.python ?? 'python3'} -m pytest -q${withArgs(options.args)} ${tests}`,
      options,
    ),

  // ── Go ───────────────────────────────────────────────────────────────────────────────────────
  goBuild: (): CheckInput => ({ name: 'build', run: 'go build ./...', failureMode: 'compile' }),
  goVet: (): CheckInput => ({ name: 'vet', run: 'go vet ./...', failureMode: 'lint' }),
  /** `go test` on the packages that hold the tests (Go tests run per package). */
  goTest: (options: TestOptions = {}) =>
    testCheck(
      'go-test',
      (tests) =>
        `go test${withArgs(options.args)} ${tests === '{hiddenTests}' ? '{hiddenTestDirs}' : '{regressionTestDirs}'}`,
      options,
    ),
};
