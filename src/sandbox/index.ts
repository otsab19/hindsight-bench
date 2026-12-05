import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ResolvedConfig } from '../config/load.js';
import type { Task } from '../tasks/schema.js';
import { execShell } from '../util/exec.js';
import { execInContainer } from './container.js';
import { SetupError } from './errors.js';
import { exportCommit, initBaseline } from './git.js';

export { SetupError };

export interface Sandbox {
  dir: string;
  /** Delete the sandbox. */
  remove(): void;
  /** Keep the sandbox on disk, even if the run is interrupted. */
  keep(): void;
}

/** Sandboxes this process made that are neither removed nor kept: deleted on Ctrl-C. */
const live = new Set<string>();

/** Delete every sandbox still in use (the CLI calls this when interrupted). */
export function removeLiveSandboxes(): void {
  for (const dir of live) fs.rmSync(dir, { recursive: true, force: true });
  live.clear();
}

export function sandboxRoot(config: ResolvedConfig): string {
  return config.sandbox.root
    ? path.resolve(path.dirname(config.configPath), config.sandbox.root)
    : path.join(os.tmpdir(), 'hindsight-bench');
}

/**
 * Copy a folder as cheaply as the disk allows: a copy-on-write clone on APFS (macOS) and on
 * btrfs/XFS (Linux), a plain copy anywhere else.
 */
export function cloneDir(from: string, to: string): void {
  const args =
    process.platform === 'darwin'
      ? ['-cR', from, to]
      : process.platform === 'linux'
        ? ['-R', '--reflink=auto', from, to]
        : null;
  if (args && spawnSync('cp', args, { stdio: 'ignore' }).status === 0) return;
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
}

function writeGitExcludes(dir: string, paths: string[]): void {
  if (paths.length === 0) return;
  const excludeFile = path.join(dir, '.git', 'info', 'exclude');
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  const lines = paths.map((entry) => `/${entry.replace(/^\/+/, '')}`);
  fs.appendFileSync(
    excludeFile,
    `\n# prepared by hindsight-bench, not the agent's work\n${lines.join('\n')}\n`,
  );
}

/**
 * A working copy of the repository at `task.preFix`, with no history (the agent can't look the
 * fix up), the variant's rules file, dependencies ready, and one baseline commit so the agent can
 * use `git diff` and its changes can be listed.
 */
export async function createSandbox({
  config,
  task,
  rulesPath = null,
}: {
  config: ResolvedConfig;
  task: Task;
  rulesPath?: string | null;
}): Promise<Sandbox> {
  const root = sandboxRoot(config);
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, `${task.id}-`));
  live.add(dir);
  const sandbox: Sandbox = {
    dir,
    remove: () => {
      live.delete(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    },
    keep: () => {
      live.delete(dir);
    },
  };

  try {
    exportCommit(config.repoDir, task.preFix, dir);
    if (rulesPath) {
      const rulesTarget = path.join(dir, config.sandbox.rulesFile);
      fs.mkdirSync(path.dirname(rulesTarget), { recursive: true });
      fs.copyFileSync(rulesPath, rulesTarget);
    }
    initBaseline(dir, `baseline (${task.id})`);

    const prepared: string[] = [];
    const { deps, copy } = config.sandbox;
    if (deps.strategy === 'clone') {
      for (const entry of deps.paths) {
        const from = path.join(config.repoDir, entry);
        if (!fs.existsSync(from)) {
          throw new SetupError(`sandbox.deps.paths: ${entry} is missing in ${config.repoDir}`);
        }
        cloneDir(from, path.join(dir, entry));
        prepared.push(entry);
      }
    }
    for (const entry of copy) {
      const from = path.join(config.repoDir, entry);
      if (!fs.existsSync(from)) continue;
      fs.mkdirSync(path.dirname(path.join(dir, entry)), { recursive: true });
      fs.cpSync(from, path.join(dir, entry), { recursive: true });
      prepared.push(entry);
    }
    if (deps.strategy === 'install') {
      prepared.push(...deps.paths);
      writeGitExcludes(dir, prepared);
      if (!deps.install)
        throw new SetupError('sandbox.deps.install is required with strategy "install".');
      const { container } = config.sandbox;
      const timeoutMs = 20 * 60_000;
      const installed = container
        ? await execInContainer(container, deps.install, {
            cwd: dir,
            timeoutMs,
            network: container.installNetwork,
          })
        : await execShell(deps.install, { cwd: dir, timeoutMs });
      if (installed.exitCode !== 0) {
        throw new SetupError(
          `"${deps.install}" failed:\n${installed.stderr || installed.stdout || installed.spawnError}`,
        );
      }
    } else {
      writeGitExcludes(dir, prepared);
    }

    // Whatever preparing changed (a lockfile an install rewrote) is part of the starting point.
    spawnSync('git', ['add', '-A'], { cwd: dir });
    spawnSync('git', ['commit', '-q', '--amend', '--no-edit', '--no-verify', '--allow-empty'], {
      cwd: dir,
    });
    return sandbox;
  } catch (error) {
    sandbox.remove();
    if (error instanceof SetupError) throw error;
    throw new SetupError((error as Error).message);
  }
}
