import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig } from '../config/load.js';
import { readManifest, readRecords } from '../results/store.js';
import { commitFiles, readFileAt } from '../sandbox/git.js';
import { matchesAny } from '../util/glob.js';
import { resolveOverridePath } from './load.js';
import type { Task } from './schema.js';

export interface TaskWarning {
  kind:
    | 'placeholder-prompt'
    | 'spoiler'
    | 'missing-contract'
    | 'exact-text'
    | 'post-failure-hint'
    | 'rules-leak';
  message: string;
  taskId?: string;
}

/** Identifiers in source text, in any of the supported languages (3+ characters). */
function identifiers(text: string): Set<string> {
  return new Set(text.match(/[A-Za-z_$][\w$]{2,}/g) ?? []);
}

/** The lines a commit added to a file (compared with its first parent). */
function addedLines(repoDir: string, fix: string, file: string): string {
  const result = spawnSync(
    'git',
    ['-c', 'diff.relative=false', 'diff', '--no-color', '--unified=0', `${fix}^`, fix, '--', file],
    { cwd: repoDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return (result.stdout ?? '')
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1))
    .join('\n');
}

/** Which of `words` appear as whole words anywhere in the repository at `ref`. */
function presentAt(repoDir: string, ref: string, words: string[]): Set<string> {
  const found = new Set<string>();
  // In batches: one `git grep` per a few hundred words keeps the command line short.
  for (let i = 0; i < words.length; i += 200) {
    const batch = words.slice(i, i + 200);
    const args = ['grep', '-I', '-h', '-o', '-w', '-F', ...batch.flatMap((w) => ['-e', w]), ref];
    const result = spawnSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
    for (const line of (result.stdout ?? '').split('\n')) {
      const word = line.slice(line.indexOf(':') + 1).trim();
      if (word) found.add(word);
    }
  }
  return found;
}

/** True if a literal substring appears anywhere in the repository at `ref`. */
function literalPresentAt(repoDir: string, ref: string, literal: string): boolean {
  const result = spawnSync('git', ['grep', '-I', '-q', '-F', '-e', literal, ref], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  return result.status === 0;
}

const stem = (file: string) => path.posix.basename(file).replace(/\.[^.]+$/, '');

function effectiveTestText(config: ResolvedConfig, task: Task): string {
  const overrides = task.hiddenTestOverrides ?? {};
  const parts: string[] = [];
  for (const file of task.hiddenTests) {
    if (overrides[file]) {
      const source = resolveOverridePath(config, overrides[file] as string);
      if (fs.existsSync(source)) {
        parts.push(fs.readFileSync(source, 'utf8'));
        continue;
      }
    }
    parts.push(readFileAt(config.repoDir, task.fix, file)?.toString('utf8') ?? '');
  }
  for (const [target, sourcePath] of Object.entries(overrides)) {
    if (task.hiddenTests.includes(target)) continue;
    const source = resolveOverridePath(config, sourcePath);
    if (fs.existsSync(source)) parts.push(fs.readFileSync(source, 'utf8'));
  }
  return parts.join('\n');
}

interface FixAnalysis {
  /** Identifiers the fix's code adds that appear nowhere in the repository before it. */
  newWords: string[];
  /** Files the fix's code adds (tests and ignored files left out). */
  addedFiles: string[];
  testText: string;
  testWords: Set<string>;
}

function analyzeFix(config: ResolvedConfig, task: Task): FixAnalysis {
  const hidden = new Set(task.hiddenTests);
  const goldFiles = commitFiles(config.repoDir, task.fix).filter(
    (file) =>
      file.status !== 'D' &&
      !hidden.has(file.path) &&
      !matchesAny(file.path, config.gold.ignore) &&
      !matchesAny(file.path, config.testFiles),
  );
  const added = new Set<string>();
  for (const file of goldFiles) {
    for (const word of identifiers(addedLines(config.repoDir, task.fix, file.path)))
      added.add(word);
  }
  const existing = presentAt(config.repoDir, task.preFix, [...added]);
  const testText = effectiveTestText(config, task);
  return {
    newWords: [...added].filter((word) => !existing.has(word)),
    addedFiles: goldFiles.filter((file) => file.status === 'A').map((file) => file.path),
    testText,
    testWords: identifiers(testText),
  };
}

const importedByTests = (fix: FixAnalysis, file: string) =>
  fix.testWords.has(stem(file)) || fix.testText.includes(file);

/**
 * Extract the expected-value expression from assertion calls, skipping input arguments passed into
 * the function under test (e.g. `assert.equal(slug('Hello World'), 'hello-world')` inspects only
 * `'hello-world'`, while `expect(fn()).toBe('exact message')` inspects `'exact message'`).
 */
function assertionExpectedSlices(testText: string): string[] {
  const slices: string[] = [];
  // Matcher-style assertions: everything inside `.toBe(...)` / `.toHaveBeenCalledWith(...)` is expected.
  const matcherRe =
    /\.(?:toBe|toEqual|toStrictEqual|toHaveBeenCalledWith|toContain)\s*\(((?:[^()\n]|\([^()\n]*\)){1,300})\)/g;
  for (const match of testText.matchAll(matcherRe)) {
    if (match[1]) slices.push(match[1]);
  }
  // Two-argument assert calls: inspect only the second top-level argument (the expected value).
  const assertRe =
    /(?:assert\.(?:strictEqual|equal)|assertEqual)\s*\(((?:[^()\n]|\([^()\n]*\)){1,300})\)/g;
  for (const match of testText.matchAll(assertRe)) {
    const args = match[1] ?? '';
    let depth = 0;
    let quote: string | null = null;
    for (let i = 0; i < args.length; i += 1) {
      const ch = args[i];
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') quote = ch;
      else if (ch === '(' || ch === '[' || ch === '{') depth += 1;
      else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
      else if (ch === ',' && depth === 0) {
        slices.push(args.slice(i + 1));
        break;
      }
    }
  }
  return slices;
}

/**
 * Find string literals asserted in hidden tests that look like prose/messages (contains a space,
 * length >= 10) and are neither in the prompt nor already in the codebase at `preFix`.
 */
function findExactTextAssertions(
  config: ResolvedConfig,
  task: Task,
  testText: string,
): { phrases: string[]; strictUndefined: boolean } {
  const promptLower = task.prompt.toLowerCase();
  const phrases: string[] = [];
  const strRe = /(['"])((?:\\.|(?!\1)[^\\\n]){10,200})\1/g;

  for (const expected of assertionExpectedSlices(testText)) {
    for (const str of expected.matchAll(strRe)) {
      const raw = str[2] ?? '';
      if (!raw.includes(' ')) continue;
      if (promptLower.includes(raw.toLowerCase())) continue;
      if (literalPresentAt(config.repoDir, task.preFix, raw)) continue;
      if (!phrases.includes(raw)) phrases.push(raw);
    }
  }

  const hasUndefinedCheck =
    /\.toBeUndefined\s*\(|\.toBe\s*\(\s*undefined\s*\)|strictEqual\s*\([^,\n]+,\s*undefined\s*\)/.test(
      testText,
    );
  const strictUndefined = hasUndefinedCheck && !/\bundefined\b/i.test(task.prompt);
  return { phrases, strictUndefined };
}

/**
 * The contract a prompt must name: what the hidden tests use that only the fix adds (identifiers
 * and new files). Without it in the prompt, no agent can pass.
 */
export function fixContract(config: ResolvedConfig, task: Task): string[] {
  const fix = analyzeFix(config, task);
  return [
    ...fix.newWords.filter((word) => fix.testWords.has(word)),
    ...fix.addedFiles.filter((file) => importedByTests(fix, file)),
  ];
}

/**
 * Check a task's prompt and hidden tests against its fix, before an agent ever sees it:
 *
 * - **spoiler**: the prompt names something only the fix adds (a new function, a new file) that
 *   the hidden tests don't use, so naming it gives the fix away;
 * - **missing-contract**: the hidden tests use something only the fix adds, and the prompt
 *   doesn't name it, so no agent can pass (the task is impossible, not hard);
 * - **exact-text**: hidden tests assert exact prose/messages or strict `undefined` not stated in
 *   the prompt (state it in the prompt if user-visible, or loosen the test via `hiddenTestOverrides`);
 * - **placeholder-prompt**: the prompt is still the TODO `task add` wrote.
 *
 * Heuristic and language-agnostic, so it warns rather than fails.
 */
export function lintTask(config: ResolvedConfig, task: Task): TaskWarning[] {
  const warnings: TaskWarning[] = [];
  if (/^TODO\b/.test(task.prompt.trim())) {
    warnings.push({
      kind: 'placeholder-prompt',
      taskId: task.id,
      message: 'the prompt is still the TODO from `task add`: describe the problem',
    });
  }

  const fix = analyzeFix(config, task);
  const promptWords = identifiers(task.prompt);
  const spoilers = fix.newWords.filter((word) => promptWords.has(word) && !fix.testWords.has(word));
  const contract = fix.newWords.filter((word) => fix.testWords.has(word) && !promptWords.has(word));
  for (const file of fix.addedFiles) {
    const named = task.prompt.includes(file) || promptWords.has(stem(file));
    const imported = importedByTests(fix, file);
    if (named && !imported) spoilers.push(file);
    if (imported && !named) contract.push(file);
  }

  if (spoilers.length > 0) {
    warnings.push({
      kind: 'spoiler',
      taskId: task.id,
      message: `the prompt names ${list(spoilers)}, which only the fix adds and the tests don't use: that gives the fix away`,
    });
  }
  if (contract.length > 0) {
    warnings.push({
      kind: 'missing-contract',
      taskId: task.id,
      message: `the hidden tests use ${list(contract)}, which only the fix adds: name it in the prompt, or no agent can pass`,
    });
  }

  const exact = findExactTextAssertions(config, task, fix.testText);
  if (exact.phrases.length > 0) {
    warnings.push({
      kind: 'exact-text',
      taskId: task.id,
      message: `the hidden tests assert exact text ${list(exact.phrases)} not in the prompt: state it in the prompt if users see it, or loosen the test with hiddenTestOverrides`,
    });
  }
  if (exact.strictUndefined) {
    warnings.push({
      kind: 'exact-text',
      taskId: task.id,
      message:
        'the hidden tests assert strictly `undefined`, which the prompt does not specify: state it in the prompt or accept falsy/null values via hiddenTestOverrides',
    });
  }
  return warnings;
}

/**
 * Flag tasks whose prompt changed after failing in an earlier run (`--since <run.jsonl>`),
 * highlighting newly added words that appear in the hidden tests or the fix.
 */
export function lintPromptDrift(
  config: ResolvedConfig,
  tasks: Task[],
  runPath: string,
): TaskWarning[] {
  const records = readRecords(runPath);
  const manifest = readManifest(runPath);
  const priorPrompts = manifest?.prompts ?? {};
  const failedTasks = new Set(records.filter((r) => !r.passed).map((r) => r.taskId));
  const warnings: TaskWarning[] = [];

  for (const task of tasks) {
    if (!failedTasks.has(task.id)) continue;
    const oldPrompt = priorPrompts[task.id];
    if (oldPrompt === undefined || oldPrompt.trim() === task.prompt.trim()) continue;
    const oldWords = identifiers(oldPrompt);
    const addedWords = [...identifiers(task.prompt)].filter((word) => !oldWords.has(word));
    let fix: FixAnalysis | null = null;
    try {
      fix = analyzeFix(config, task);
    } catch {
      fix = null;
    }
    const leaked = fix
      ? addedWords.filter((word) => fix.testWords.has(word) || fix.newWords.includes(word))
      : [];
    const hint =
      leaked.length > 0
        ? ` — newly added ${list(leaked)} appear in the hidden tests or fix (this looks like the answer, not the problem)`
        : '';
    warnings.push({
      kind: 'post-failure-hint',
      taskId: task.id,
      message: `prompt changed after failing in ${path.basename(runPath)}${hint}`,
    });
  }
  return warnings;
}

const COMMON_WORDS = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'return',
  'const',
  'function',
  'async',
  'await',
  'import',
  'export',
  'default',
  'class',
  'throw',
  'error',
  'test',
  'tests',
  'check',
  'value',
  'values',
  'string',
  'number',
  'object',
  'array',
  'index',
  'result',
  'data',
  'file',
  'files',
  'code',
  'when',
  'with',
  'from',
  'that',
  'this',
  'must',
  'should',
  'always',
  'never',
]);

/**
 * Warn when a rules file names identifiers that only a task's fix introduces: that means the rule
 * describes the task's answer, so the task should be marked `split: "dev"` rather than holdout.
 */
export function lintRulesFile(
  config: ResolvedConfig,
  tasks: Task[],
  rulesPath: string,
): TaskWarning[] {
  const rulesText = fs.readFileSync(rulesPath, 'utf8');
  const rulesWords = identifiers(rulesText);
  const warnings: TaskWarning[] = [];

  for (const task of tasks) {
    let fix: FixAnalysis;
    try {
      fix = analyzeFix(config, task);
    } catch {
      continue;
    }
    const overlap = fix.newWords.filter(
      (word) => word.length >= 4 && !COMMON_WORDS.has(word.toLowerCase()) && rulesWords.has(word),
    );
    if (overlap.length === 0) continue;
    const splitHint =
      task.split === 'dev'
        ? ' (already split: "dev")'
        : '; mark this task `split: "dev"` so it does not skew holdout comparisons';
    warnings.push({
      kind: 'rules-leak',
      taskId: task.id,
      message: `${path.basename(rulesPath)} names ${list(overlap)}, which only ${task.id}'s fix adds${splitHint}`,
    });
  }
  return warnings;
}

function list(words: string[]): string {
  const unique = [...new Set(words)];
  const shown = unique.slice(0, 5).map((word) => `\`${word}\``);
  return unique.length > 5 ? `${shown.join(', ')} and ${unique.length - 5} more` : shown.join(', ');
}
