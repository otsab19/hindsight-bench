import { spawn, spawnSync } from 'node:child_process';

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

export function headCommit(repoDir: string): string | null {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** Stream `git archive <ref>` into `targetDir` (no history comes along). */
export function exportCommit(repoDir: string, ref: string, targetDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const archive = spawn('git', ['archive', '--format=tar', ref], { cwd: repoDir });
    const untar = spawn('tar', ['-xf', '-', '-C', targetDir]);
    let archiveError = '';
    let untarError = '';
    archive.stderr.on('data', (chunk: Buffer) => {
      archiveError += chunk.toString();
    });
    untar.stderr.on('data', (chunk: Buffer) => {
      untarError += chunk.toString();
    });
    archive.stdout.pipe(untar.stdin);
    let archiveCode: number | null = null;
    archive.on('close', (code) => {
      archiveCode = code;
    });
    archive.on('error', reject);
    untar.on('error', reject);
    untar.on('close', (code) => {
      if (archiveCode !== 0 && archiveCode !== null) {
        reject(new Error(`git archive ${ref} failed: ${archiveError.trim()}`));
      } else if (code !== 0) {
        reject(new Error(`tar failed: ${untarError.trim()}`));
      } else resolve();
    });
  });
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

/** The files a commit changed compared with its first parent. */
export function commitFiles(repoDir: string, ref: string): CommitFile[] {
  const out = git(repoDir, ['diff-tree', '--no-commit-id', '-r', '--name-status', '-z', '-M', ref]);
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

export function initBaseline(dir: string, message: string): void {
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'bench@hindsight.invalid']);
  git(dir, ['config', 'user.name', 'hindsight-bench']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '--allow-empty', '-m', message]);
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
