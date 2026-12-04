import { spawn } from 'node:child_process';

export interface ExecResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  /** Start-up failure (command not found, bad cwd…). */
  spawnError?: string;
}

export interface ExecOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  input?: string;
  /** Keep at most this many characters of each stream (head and tail). */
  maxOutputChars?: number;
}

const DEFAULT_MAX_OUTPUT = 200_000;

/** How to kill each command still running, so an interrupted run leaves no agent behind. */
const running = new Set<() => void>();

/**
 * Kill every command this process started that is still running. Commands run in their own
 * process group (so a timeout can kill all an agent started), which also means Ctrl-C doesn't
 * reach them: the CLI calls this on SIGINT and SIGTERM.
 */
export function killRunningProcesses(): void {
  for (const kill of running) kill();
  running.clear();
}

/** Keep the start and the end of long output: errors are usually in one of them. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.4);
  const tail = max - head;
  return `${text.slice(0, head)}\n… (${text.length - max} characters cut) …\n${text.slice(-tail)}`;
}

function run(
  command: string,
  args: string[] | null,
  { cwd, env, timeoutMs, input, maxOutputChars = DEFAULT_MAX_OUTPUT }: ExecOptions,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(command, args ?? [], {
      cwd,
      env: { ...process.env, ...env },
      shell: args === null,
      // Own process group, so a timeout kills everything the command started (agents spawn a lot).
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const killTree = () => {
      if (child.pid === undefined) return;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    };

    running.add(killTree);

    const timer =
      timeoutMs && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree();
          }, timeoutMs)
        : null;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > maxOutputChars * 2) stdout = clip(stdout, maxOutputChars);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > maxOutputChars * 2) stderr = clip(stderr, maxOutputChars);
    });

    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      running.delete(killTree);
      if (timer) clearTimeout(timer);
      resolve({
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: clip(stdout, maxOutputChars),
        stderr: clip(stderr, maxOutputChars),
        ...(spawnError ? { spawnError } : {}),
      });
    };

    child.on('error', (error) => finish(null, error.message));
    child.on('close', (code) => finish(code));

    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

/** Run a shell command line (checks from the config: `npx jest {hiddenTests}`). */
export function execShell(commandLine: string, options: ExecOptions): Promise<ExecResult> {
  return run(commandLine, null, options);
}

/** Run a program with arguments, no shell (agent CLIs, git). */
export function execFile(
  program: string,
  args: string[],
  options: ExecOptions,
): Promise<ExecResult> {
  return run(program, args, options);
}

/** Quote one argument for a POSIX shell. */
export function shellQuote(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
