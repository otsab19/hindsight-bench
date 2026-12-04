import { spawnSync } from 'node:child_process';
import path from 'node:path';
import type { ResolvedConfig } from '../config/load.js';
import { commitFiles, readFileAt } from '../sandbox/git.js';
import { matchesAny } from '../util/glob.js';
import type { Task } from './schema.js';

export interface TaskWarning {
  kind: 'placeholder-prompt' | 'spoiler' | 'missing-contract';
  message: string;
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

const stem = (file: string) => path.posix.basename(file).replace(/\.[^.]+$/, '');

/**
 * Check a task's prompt against its fix, before an agent ever sees it:
 *
 * - **spoiler**: the prompt names something only the fix adds (a new function, a new file) that
 *   the hidden tests don't use, so naming it gives the fix away;
 * - **missing-contract**: the hidden tests use something only the fix adds, and the prompt
 *   doesn't name it, so no agent can pass (the task is impossible, not hard);
 * - **placeholder-prompt**: the prompt is still the TODO `task add` wrote.
 *
 * Heuristic and language-agnostic (whole-word identifiers), so it warns rather than fails.
 */
export function lintTask(config: ResolvedConfig, task: Task): TaskWarning[] {
  const warnings: TaskWarning[] = [];
  if (/^TODO\b/.test(task.prompt.trim())) {
    warnings.push({
      kind: 'placeholder-prompt',
      message: 'the prompt is still the TODO from `task add`: describe the problem',
    });
  }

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
  const newWords = [...added].filter((word) => !existing.has(word));

  const testText = task.hiddenTests
    .map((file) => readFileAt(config.repoDir, task.fix, file)?.toString('utf8') ?? '')
    .join('\n');
  const testWords = identifiers(testText);
  const promptWords = identifiers(task.prompt);

  const spoilers = newWords.filter((word) => promptWords.has(word) && !testWords.has(word));
  const contract = newWords.filter((word) => testWords.has(word) && !promptWords.has(word));
  for (const file of goldFiles.filter((f) => f.status === 'A')) {
    const named = task.prompt.includes(file.path) || promptWords.has(stem(file.path));
    const imported = testWords.has(stem(file.path)) || testText.includes(file.path);
    if (named && !imported) spoilers.push(file.path);
    if (imported && !named) contract.push(file.path);
  }

  if (spoilers.length > 0) {
    warnings.push({
      kind: 'spoiler',
      message: `the prompt names ${list(spoilers)}, which only the fix adds and the tests don't use: that gives the fix away`,
    });
  }
  if (contract.length > 0) {
    warnings.push({
      kind: 'missing-contract',
      message: `the hidden tests use ${list(contract)}, which only the fix adds: name it in the prompt, or no agent can pass`,
    });
  }
  return warnings;
}

function list(words: string[]): string {
  const unique = [...new Set(words)];
  const shown = unique.slice(0, 5).map((word) => `\`${word}\``);
  return unique.length > 5 ? `${shown.join(', ')} and ${unique.length - 5} more` : shown.join(', ');
}
