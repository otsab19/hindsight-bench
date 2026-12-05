import fs from 'node:fs';
import type { ResolvedConfig } from '../config/load.js';
import { commitFiles, commitSubject, parentOf, resolveCommit } from '../sandbox/git.js';
import { matchesAny } from '../util/glob.js';
import { saveTasks, TasksError } from './load.js';
import { fromLegacyTask, type TaskInput } from './schema.js';

export interface DraftOptions {
  fix: string;
  id?: string;
  title?: string;
  category?: string;
  /** Hidden tests; default: the test files the commit changed. */
  tests?: string[];
  prompt?: string;
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/^(fix|feat|refactor|chore)(\([^)]*\))?!?:\s*/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
}

/**
 * A task drafted from a fix commit: its parent as the start, the test files it changed as the
 * hidden tests, the commit subject as the title. The prompt is a placeholder to rewrite: describe
 * the problem and the public contract, never the fix.
 */
export function draftTask(config: ResolvedConfig, options: DraftOptions): TaskInput {
  const fix = resolveCommit(config.repoDir, options.fix);
  const preFix = parentOf(config.repoDir, fix);
  const subject = commitSubject(config.repoDir, fix);
  const changed = commitFiles(config.repoDir, fix);
  const tests =
    options.tests ??
    changed
      .filter((file) => file.status !== 'D' && matchesAny(file.path, config.testFiles))
      .map((file) => file.path);
  if (tests.length === 0) {
    throw new TasksError(
      `${fix.slice(0, 7)} changed no test files (by testFiles in the config). Pass --tests with the tests that prove the fix.`,
    );
  }
  return {
    id: options.id ?? slugify(subject),
    title: options.title ?? subject,
    category: options.category ?? 'uncategorized',
    preFix: preFix.slice(0, 12),
    fix: fix.slice(0, 12),
    hiddenTests: tests,
    prompt:
      options.prompt ??
      `TODO: describe the problem as a user or teammate would see it, and the expected behaviour. Name the public API involved, not the fix. (From the commit: "${subject}")`,
  };
}

function existingEntries(config: ResolvedConfig): unknown[] {
  if (!fs.existsSync(config.tasksPath)) return [];
  const raw = JSON.parse(fs.readFileSync(config.tasksPath, 'utf8'));
  return Array.isArray(raw) ? raw : (raw.tasks ?? []);
}

/** Throw when the tasks file already has a task with this id. */
export function assertNewTaskId(config: ResolvedConfig, id: string): void {
  const taken = existingEntries(config).some(
    (entry) => (fromLegacyTask(entry as Record<string, unknown>) as { id?: string }).id === id,
  );
  if (taken)
    throw new TasksError(`A task with id "${id}" already exists. Pass --id to name this one.`);
}

/** Add a drafted task to the tasks file (created if missing). */
export function addTask(config: ResolvedConfig, task: TaskInput): void {
  assertNewTaskId(config, task.id);
  saveTasks(config.tasksPath, [...existingEntries(config), task]);
}
