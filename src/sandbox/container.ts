import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Config } from '../config/schema.js';
import { type ExecResult, execFile } from '../util/exec.js';
import { SetupError } from './errors.js';

export type ContainerConfig = NonNullable<Config['sandbox']['container']>;
type Network = ContainerConfig['network'];

/** Marks every container this tool starts, so they can be found and removed. */
export const CONTAINER_LABEL = 'hindsight-bench';

/** Containers still running: removed on Ctrl-C (killing the docker client doesn't stop them). */
const live = new Set<string>();

/** Remove every container this process started that is still running (the CLI calls this when interrupted). */
export function removeLiveContainers(): void {
  if (live.size === 0) return;
  spawnSync('docker', ['rm', '-f', ...live], { stdio: 'ignore', timeout: 30_000 });
  live.clear();
}

const imageIds = new Map<string, string>();

/**
 * Check Docker is running and the image is here (pulling it if not), once per image and process.
 * Returns the image id, for the run manifest. Throws a `SetupError` otherwise.
 */
export function prepareImage(container: ContainerConfig): string {
  const known = imageIds.get(container.image);
  if (known) return known;
  const info = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (info.error || info.status !== 0) {
    const why = (info.stderr || info.error?.message || '').trim().split('\n')[0];
    throw new SetupError(`sandbox.container needs Docker, and it isn't running: ${why}`);
  }
  const inspect = () =>
    spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', container.image], {
      encoding: 'utf8',
    });
  let found = inspect();
  if (found.status !== 0) {
    const pull = spawnSync('docker', ['pull', '--quiet', container.image], {
      encoding: 'utf8',
      timeout: 15 * 60_000,
    });
    if (pull.status !== 0)
      throw new SetupError(`Couldn't pull ${container.image}: ${pull.stderr.trim()}`);
    found = inspect();
  }
  const id = found.stdout.trim();
  imageIds.set(container.image, id);
  return id;
}

/**
 * Run a shell command in a throwaway container. The sandbox is mounted at its own path, so paths
 * in output match the host's. The container runs as your user, so nothing it writes is root's.
 * It gets only the variables in `env`, plus HOME=/tmp.
 */
export async function execInContainer(
  container: ContainerConfig,
  command: string,
  {
    cwd,
    env = {},
    timeoutMs,
    maxOutputChars,
    network = container.network,
  }: {
    cwd: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
    maxOutputChars?: number;
    network?: Network;
  },
): Promise<ExecResult> {
  prepareImage(container);
  const dir = fs.realpathSync(cwd);
  const name = `hindsight-${randomBytes(6).toString('hex')}`;
  const args = ['run', '--rm', '--init', '--name', name, '--label', CONTAINER_LABEL];
  args.push('--network', network, '-v', `${dir}:${dir}`, '-w', dir, '-e', 'HOME=/tmp');
  if (typeof process.getuid === 'function' && typeof process.getgid === 'function')
    args.push('--user', `${process.getuid()}:${process.getgid()}`);
  if (container.cpus !== undefined) args.push('--cpus', String(container.cpus));
  if (container.memory) args.push('--memory', container.memory, '--memory-swap', container.memory);
  for (const [key, value] of Object.entries(env))
    if (value !== undefined) args.push('-e', `${key}=${value}`);
  args.push(container.image, 'sh', '-c', command);
  live.add(name);
  let result: ExecResult | undefined;
  try {
    result = await execFile('docker', args, {
      cwd: dir,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxOutputChars !== undefined ? { maxOutputChars } : {}),
    });
    return result;
  } finally {
    // A timeout kills the docker client, not the container: remove it, or it keeps running.
    if (!result || result.timedOut || result.spawnError)
      spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 30_000 });
    live.delete(name);
  }
}
