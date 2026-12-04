import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { fromLegacyTask, type Task, TaskSchema } from './schema.js';

export class TasksError extends Error {
  override name = 'TasksError';
}

/** Read a tasks file: `{ tasks: [...] }` or a bare array, in this schema or the prototype's. */
export function loadTasks(tasksPath: string): Task[] {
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
  return tasks;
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

/** Write tasks back (used by `task add` and by `validate --mark-flaky`). */
export function saveTasks(tasksPath: string, tasks: unknown[]): void {
  const body = {
    $schema: 'https://unpkg.com/hindsight-bench/schema/tasks.schema.json',
    version: 1,
    tasks,
  };
  fs.mkdirSync(path.dirname(tasksPath), { recursive: true });
  fs.writeFileSync(tasksPath, `${JSON.stringify(body, null, 2)}\n`);
}
