import { spawnSync } from 'node:child_process';
import type { ResolvedConfig } from '../config/load.js';
import { commitFiles } from '../sandbox/git.js';
import { matchesAny } from '../util/glob.js';

export interface Suggestion {
  /** The fix commit (full id). */
  fix: string;
  subject: string;
  /** Test files it changed: the hidden tests `task add` would propose. */
  tests: string[];
  /** Other files it changed (the gold answer, `gold.ignore` left out). */
  sourceFiles: string[];
  /** Lines added plus removed in those other files. */
  sourceLines: number;
}

/** Commit messages that sound like a fix: "fix", "bug", "regression", "closes #12"… */
const FIX_MESSAGE =
  /\b(fix(e[sd]|ing)?|bug(fix)?|hotfix|regression|broken|crash(es|ed)?|resolve[sd]?|close[sd]?)\b|#\d+/i;

/** Up to this many commits are read from the history. */
const SCAN_LIMIT = 5_000;

function git(repoDir: string, args: string[]): string {
  const result = spawnSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

function sourceLineCount(repoDir: string, fix: string, files: Set<string>): number {
  const out = git(repoDir, [
    '-c',
    'diff.relative=false',
    'diff',
    '--numstat',
    '-z',
    `${fix}^`,
    fix,
  ]);
  let lines = 0;
  // -z: "added\tremoved\tpath\0", or "added\tremoved\t\0from\0to\0" for a rename.
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const [added, removed, file] = (parts[i] as string).split('\t');
    if (added === undefined || removed === undefined) continue;
    let target = file;
    if (file === '') {
      target = parts[i + 2];
      i += 2;
    }
    if (target && files.has(target)) lines += (Number(added) || 0) + (Number(removed) || 0);
  }
  return lines;
}

/**
 * Commits on the main line that look like bug fixes and would make good tasks: they change
 * test files (the hidden tests) and other code (the answer), smallest change first. Commits already
 * used by a task are left out.
 */
export function suggestTasks(
  config: ResolvedConfig,
  {
    since,
    limit = 20,
    anyMessage = false,
    exclude = [],
  }: {
    /** Only commits after this date (anything `git log --since` takes: "6.months", "2026-01-01"). */
    since?: string;
    limit?: number;
    /** Also commits whose message doesn't sound like a fix. */
    anyMessage?: boolean;
    /** Commit ids (or prefixes) to leave out: the fixes of existing tasks. */
    exclude?: string[];
  } = {},
): Suggestion[] {
  const args = [
    'log',
    '--first-parent',
    `--max-count=${SCAN_LIMIT}`,
    '--format=%H%x1f%P%x1f%s%x1e',
  ];
  if (since) args.push(`--since=${since}`);
  const commits = git(config.repoDir, args)
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [fix = '', parents = '', subject = ''] = entry.split('\x1f');
      return { fix, parents: parents.split(' ').filter(Boolean), subject };
    });

  const suggestions: Suggestion[] = [];
  for (const commit of commits) {
    if (commit.parents.length === 0) continue; // the first commit has nothing to start from
    if (!anyMessage && !FIX_MESSAGE.test(commit.subject)) continue;
    if (exclude.some((id) => commit.fix.startsWith(id) || id.startsWith(commit.fix))) continue;
    const changed = commitFiles(config.repoDir, commit.fix).filter((file) => file.status !== 'D');
    const tests = changed
      .filter((file) => matchesAny(file.path, config.testFiles))
      .map((file) => file.path);
    const sourceFiles = changed
      .filter(
        (file) =>
          !matchesAny(file.path, config.testFiles) && !matchesAny(file.path, config.gold.ignore),
      )
      .map((file) => file.path);
    if (tests.length === 0 || sourceFiles.length === 0) continue;
    suggestions.push({
      fix: commit.fix,
      subject: commit.subject,
      tests,
      sourceFiles,
      sourceLines: sourceLineCount(config.repoDir, commit.fix, new Set(sourceFiles)),
    });
  }
  // Small, focused fixes isolate best: fewest files, then fewest lines.
  suggestions.sort(
    (a, b) => a.sourceFiles.length - b.sourceFiles.length || a.sourceLines - b.sourceLines,
  );
  return suggestions.slice(0, limit);
}
