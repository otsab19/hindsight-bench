import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { ResolvedConfig } from '../config/load.js';
import { readFileAt } from '../sandbox/git.js';
import { fromLegacyTask, type Suite, SuiteSchema, type Task, TaskSchema } from './schema.js';

export class TasksError extends Error {
  override name = 'TasksError';
}

export interface LoadedTasksFile {
  suite?: Suite;
  tasks: Task[];
}

/** Read a tasks file together with its optional `suite` metadata. */
export function loadTasksFile(tasksPath: string): LoadedTasksFile {
  if (!fs.existsSync(tasksPath)) {
    throw new TasksError(
      `No tasks file at ${tasksPath}. Add one with \`hindsight task add <sha>\`.`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
  } catch (error) {
    throw new TasksError(`${tasksPath} is not valid JSON: ${(error as Error).message}`);
  }
  const list = Array.isArray(raw) ? raw : (raw as { tasks?: unknown })?.tasks;
  if (!Array.isArray(list)) throw new TasksError(`${tasksPath} has no "tasks" list.`);

  let suite: Suite | undefined;
  if (
    !Array.isArray(raw) &&
    raw &&
    typeof raw === 'object' &&
    'suite' in raw &&
    raw.suite !== undefined
  ) {
    const parsedSuite = SuiteSchema.safeParse((raw as { suite?: unknown }).suite);
    if (!parsedSuite.success) {
      throw new TasksError(`${tasksPath} (suite):\n${z.prettifyError(parsedSuite.error)}`);
    }
    suite = parsedSuite.data;
  }

  const tasks: Task[] = [];
  const problems: string[] = [];
  list.forEach((entry, index) => {
    const parsed = TaskSchema.safeParse(fromLegacyTask((entry ?? {}) as Record<string, unknown>));
    if (parsed.success) tasks.push(parsed.data);
    else {
      const id = (entry as { id?: string })?.id ?? `#${index + 1}`;
      problems.push(`task ${id}:\n${z.prettifyError(parsed.error)}`);
    }
  });
  if (problems.length > 0) throw new TasksError(`${tasksPath}:\n${problems.join('\n')}`);

  const seen = new Set<string>();
  for (const task of tasks) {
    if (seen.has(task.id)) throw new TasksError(`Two tasks share the id "${task.id}".`);
    seen.add(task.id);
  }
  return { ...(suite ? { suite } : {}), tasks };
}

/** Read a tasks file: `{ tasks: [...] }` or a bare array, in this schema or the prototype's. */
export function loadTasks(tasksPath: string): Task[] {
  return loadTasksFile(tasksPath).tasks;
}

/** Resolve a `hiddenTestOverrides` source path (relative to the tasks file folder). */
export function resolveOverridePath(config: ResolvedConfig, sourcePath: string): string {
  return path.resolve(path.dirname(config.tasksPath), sourcePath);
}

/**
 * Deterministic fingerprint of everything that defines a task and its grading: prompt, commits,
 * hidden tests and their contents at `fix`, any `hiddenTestOverrides` contents, regression tests,
 * matrix, and configured checks. Changing any of these produces a new hash so `compare` and
 * `run --resume` refuse to mix incomparable attempts.
 */
export function taskFingerprint(config: ResolvedConfig, task: Task): string {
  const hash = createHash('sha256');
  const updateJson = (label: string, value: unknown) => {
    hash.update(`${label}:`);
    hash.update(JSON.stringify(value));
    hash.update('\0');
  };
  updateJson('prompt', task.prompt);
  updateJson('preFix', task.preFix);
  updateJson('fix', task.fix);
  updateJson('regressionTests', task.regressionTests);
  updateJson('matrix', task.matrix ?? null);
  for (const file of [...task.hiddenTests].sort()) {
    hash.update(`hidden:${file}\0`);
    const content = readFileAt(config.repoDir, task.fix, file);
    if (content) hash.update(content);
    hash.update('\0');
  }
  const overrides = task.hiddenTestOverrides ?? {};
  for (const target of Object.keys(overrides).sort()) {
    const source = resolveOverridePath(config, overrides[target] as string);
    hash.update(`override:${target}\0`);
    if (fs.existsSync(source)) hash.update(fs.readFileSync(source));
    hash.update('\0');
  }
  updateJson(
    'checks',
    config.checks.map((check) => ({
      name: check.name,
      run: check.run,
      failureMode: check.failureMode,
      timeoutSec: check.timeoutSec,
      matrix: check.matrix ?? null,
      changedFiles: check.changedFiles ?? null,
      env: check.env
        ? Object.fromEntries(Object.entries(check.env).sort(([a], [b]) => a.localeCompare(b)))
        : null,
    })),
  );
  return hash.digest('hex').slice(0, 16);
}

export function selectTasks(
  tasks: Task[],
  { ids, limit, includeFlaky = false }: { ids?: string[]; limit?: number; includeFlaky?: boolean },
): Task[] {
  let selected = tasks;
  if (ids && ids.length > 0) {
    const unknown = ids.filter((id) => !tasks.some((task) => task.id === id));
    if (unknown.length > 0) throw new TasksError(`Unknown task ids: ${unknown.join(', ')}`);
    selected = ids.map((id) => tasks.find((task) => task.id === id) as Task);
  } else if (!includeFlaky) {
    selected = tasks.filter((task) => !task.flaky);
  }
  return limit && limit > 0 ? selected.slice(0, limit) : selected;
}

/** Write tasks back (used by `task add` and by `validate --mark-flaky`), preserving `suite`. */
export function saveTasks(tasksPath: string, tasks: unknown[], suite?: Suite): void {
  let existingSuite = suite;
  if (!existingSuite && fs.existsSync(tasksPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(tasksPath, 'utf8')) as { suite?: Suite };
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.suite) {
        existingSuite = raw.suite;
      }
    } catch {
      // ignore unreadable file when saving fresh
    }
  }
  const body = {
    $schema: 'https://unpkg.com/hindsight-bench/schema/tasks.schema.json',
    version: 1,
    ...(existingSuite ? { suite: existingSuite } : {}),
    tasks,
  };
  fs.mkdirSync(path.dirname(tasksPath), { recursive: true });
  fs.writeFileSync(tasksPath, `${JSON.stringify(body, null, 2)}\n`);
}
