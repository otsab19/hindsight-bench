import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

/** The full commit id, or an error naming the ref that doesn't exist. */
export function resolveCommit(repoDir: string, ref: string): string {
  return git(repoDir, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
}

export function parentOf(repoDir: string, ref: string): string {
  return resolveCommit(repoDir, `${ref}^`);
}

export function commitSubject(repoDir: string, ref: string): string {
  return git(repoDir, ['log', '-1', '--format=%s', ref]).trim();
}

/** A commit's whole message: subject and body. */
export function commitMessage(repoDir: string, ref: string): string {
  return git(repoDir, ['log', '-1', '--format=%B', ref]).trim();
}

export function headCommit(repoDir: string): string | null {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * Write the files of `ref` into `targetDir`, with no history. A throwaway index is used (the
 * repository's own index and working tree are left alone), and unlike `git archive` nothing marked
 * `export-ignore` in .gitattributes is dropped: test folders often are.
 */
export function exportCommit(repoDir: string, ref: string, targetDir: string): void {
  const indexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hindsight-index-'));
  const options = {
    cwd: repoDir,
    encoding: 'utf8' as const,
    env: { ...process.env, GIT_INDEX_FILE: path.join(indexDir, 'index') },
  };
  try {
    // Files as they are stored: a global core.autocrlf mustn't rewrite line endings on the way.
    const read = spawnSync('git', ['read-tree', ref], options);
    if (read.status !== 0) throw new Error(`Can't read ${ref}: ${read.stderr.trim()}`);
    const prefix = `${path.resolve(targetDir)}${path.sep}`;
    const checkout = spawnSync(
      'git',
      ['-c', 'core.autocrlf=false', 'checkout-index', '--all', '--force', `--prefix=${prefix}`],
      { ...options, maxBuffer: 64 * 1024 * 1024 },
    );
    if (checkout.status !== 0) {
      throw new Error(`Can't write ${ref} to ${targetDir}: ${checkout.stderr.trim()}`);
    }
  } finally {
    fs.rmSync(indexDir, { recursive: true, force: true });
  }
}

/** A file's contents at a commit, or null when it doesn't exist there. */
export function readFileAt(repoDir: string, ref: string, file: string): Buffer | null {
  const result = spawnSync('git', ['show', `${ref}:${file}`], {
    cwd: repoDir,
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout : null;
}

export interface CommitFile {
  /** A (added), M (modified), D (deleted); renames are split into D old + A new. */
  status: 'A' | 'M' | 'D';
  path: string;
}

/**
 * The files a commit changed compared with its first parent. A merge commit counts too: it brings
 * in everything its branch changed (`git diff-tree <merge>` alone would list nothing).
 */
export function commitFiles(repoDir: string, ref: string): CommitFile[] {
  const out = git(repoDir, [
    '-c',
    'diff.relative=false',
    'diff',
    '--name-status',
    '-z',
    '-M',
    `${ref}^`,
    ref,
  ]);
  const parts = out.split('\0').filter(Boolean);
  const files: CommitFile[] = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i] as string;
    if (status.startsWith('R') || status.startsWith('C')) {
      const from = parts[i + 1] as string;
      const to = parts[i + 2] as string;
      if (status.startsWith('R')) files.push({ status: 'D', path: from });
      files.push({ status: 'A', path: to });
      i += 3;
    } else {
      const code = status[0] === 'A' || status[0] === 'D' ? status[0] : 'M';
      files.push({ status: code as CommitFile['status'], path: parts[i + 1] as string });
      i += 2;
    }
  }
  return files;
}

/**
 * Settings that make a sandbox's git behave the same on every machine: the user's global hooks,
 * global ignore file, line-ending conversion and fsmonitor daemon stay out of it.
 */
const SANDBOX_GIT_CONFIG: Array<[string, string]> = [
  ['user.email', 'bench@hindsight.invalid'],
  ['user.name', 'hindsight-bench'],
  ['commit.gpgsign', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['core.excludesFile', '/dev/null'],
  ['core.autocrlf', 'false'],
  ['core.safecrlf', 'false'],
  ['core.fsmonitor', 'false'],
];

/** A fresh repository in `dir` whose one commit holds everything there now. */
export function initBaseline(dir: string, message: string): void {
  // No template: a global init.templateDir can't bring hooks in.
  git(dir, ['init', '-q', '-b', 'main', '--template=']);
  for (const [key, value] of SANDBOX_GIT_CONFIG) git(dir, ['config', key, value]);
  // Forced: every file here was tracked at the commit, even ones its .gitignore matches.
  git(dir, ['add', '-A', '--force']);
  git(dir, ['commit', '-q', '--no-verify', '--allow-empty', '-m', message]);
}

/** Files added, changed or deleted since the baseline commit (untracked included). */
export function changedSinceBaseline(dir: string): string[] {
  const out = git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const parts = out.split('\0').filter(Boolean);
  const files: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i] as string;
    const code = entry.slice(0, 2);
    files.push(entry.slice(3));
    // A rename lists the old path next: it changed too.
    if (code.includes('R') || code.includes('C')) {
      i += 1;
      if (parts[i]) files.push(parts[i] as string);
    }
  }
  return [...new Set(files)].sort();
}

/**
 * Everything changed since the baseline as a unified diff, new files included and binary files
 * named only. Prefixes, colour and external diff tools are pinned so the user's git config can't
 * change the output.
 */
export function patchSinceBaseline(dir: string): string {
  spawnSync('git', ['add', '-A', '-N'], { cwd: dir });
  const result = spawnSync(
    'git',
    [
      '-c',
      'diff.noprefix=false',
      '-c',
      'diff.mnemonicPrefix=false',
      '-c',
      'diff.relative=false',
      'diff',
      '--no-color',
      '--no-ext-diff',
    ],
    { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return result.stdout ?? '';
}

/** Lines added and removed since the baseline (untracked files counted in full). */
export function diffStats(dir: string): { added: number; removed: number } {
  spawnSync('git', ['add', '-A', '-N'], { cwd: dir });
  const out = spawnSync('git', ['diff', '--numstat'], { cwd: dir, encoding: 'utf8' }).stdout ?? '';
  let added = 0;
  let removed = 0;
  for (const line of out.split('\n')) {
    const [a, r] = line.split('\t');
    if (a && a !== '-') added += Number(a) || 0;
    if (r && r !== '-') removed += Number(r) || 0;
  }
  return { added, removed };
}
