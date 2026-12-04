import path from 'node:path';
import { shellQuote } from '../util/exec.js';

export interface PlaceholderValues {
  taskId: string;
  hiddenTests: string[];
  regressionTests: string[];
  changedFiles: string[];
}

/** The folders of some files, as `./dir` (what `go test` takes), each once. */
export function dirsOf(files: string[]): string[] {
  const dirs = files.map((file) => {
    const dir = path.posix.dirname(file);
    return dir === '.' ? '.' : `./${dir}`;
  });
  return [...new Set(dirs)];
}

function listFor(key: string, values: PlaceholderValues): string[] | null {
  switch (key) {
    case 'hiddenTests':
      return values.hiddenTests;
    case 'regressionTests':
      return values.regressionTests;
    case 'changedFiles':
      return values.changedFiles;
    case 'hiddenTestDirs':
      return dirsOf(values.hiddenTests);
    case 'changedDirs':
      return dirsOf(values.changedFiles);
    case 'regressionTestDirs':
      return dirsOf(values.regressionTests);
    default:
      return null;
  }
}

/**
 * Fill a check's command. A path placeholder with nothing to list skips the check (nothing to
 * lint, no regression tests): `{ command: null, skipped: 'no changedFiles' }`.
 */
export function expandCommand(
  template: string,
  values: PlaceholderValues,
): { command: string; skipped?: undefined } | { command: null; skipped: string } {
  let skipped: string | null = null;
  const command = template.replace(/\{(\w+)\}/g, (match, key: string) => {
    if (key === 'taskId') return shellQuote(values.taskId);
    const list = listFor(key, values);
    if (list === null) return match;
    if (list.length === 0) skipped ??= `no ${key}`;
    return list.map(shellQuote).join(' ');
  });
  return skipped ? { command: null, skipped } : { command };
}

/** Every combination of a matrix: { A: [1, 2], B: [x] } → [{A:1,B:x}, {A:2,B:x}]. */
export function matrixCombinations(
  matrix: Record<string, string[]> | undefined,
): Array<Record<string, string>> {
  if (!matrix || Object.keys(matrix).length === 0) return [{}];
  return Object.entries(matrix).reduce<Array<Record<string, string>>>(
    (combos, [key, values]) =>
      combos.flatMap((combo) => values.map((value) => ({ ...combo, [key]: value }))),
    [{}],
  );
}

/** A check's matrix, with the task's values for the keys both set. */
export function effectiveMatrix(
  checkMatrix: Record<string, string[]> | undefined,
  taskMatrix: Record<string, string[]> | undefined,
): Record<string, string[]> | undefined {
  if (!checkMatrix) return undefined;
  const merged: Record<string, string[]> = { ...checkMatrix };
  for (const key of Object.keys(checkMatrix)) {
    const fromTask = taskMatrix?.[key];
    if (fromTask) merged[key] = fromTask;
  }
  return merged;
}
