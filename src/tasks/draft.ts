import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ResolvedConfig } from '../config/load.js';
import { getRunner } from '../runners/index.js';
import type { Usage } from '../runners/types.js';
import { commitMessage, readFileAt } from '../sandbox/git.js';
import { clip } from '../util/exec.js';
import { fixContract, lintTask, type TaskWarning } from './lint.js';
import { TasksError } from './load.js';
import { type Task, TaskSchema } from './schema.js';

/** The file the drafting agent writes its prompt to. */
export const DRAFT_FILE = 'TASK_PROMPT.md';

const TEST_FILE_LIMIT = 12_000;

/**
 * What the drafting agent is asked. It gets the fix's commit message, the hidden tests and the
 * contract, and never the fix's code or file list: what it doesn't see, it can't give away.
 */
export function draftingPrompt(config: ResolvedConfig, task: Task): string {
  const tests = task.hiddenTests
    .map((file) => {
      const text = readFileAt(config.repoDir, task.fix, file)?.toString('utf8') ?? '';
      return `<file path="${file}">\n${clip(text, TEST_FILE_LIMIT)}\n</file>`;
    })
    .join('\n\n');
  const contract = fixContract(config, task);
  return `You are writing the task description for a coding benchmark. An engineer gets your description and the code as it was before a bug was fixed, and must fix the bug. Hidden tests, shown below, decide whether they did.

Write it the way a user or teammate would report the bug: what goes wrong, how to see it, and what should happen instead. Name the public functions, commands or endpoints involved.

- Describe the problem, never the fix: no implementation steps, and no new function or file names unless the tests need them.
- ${contract.length > 0 ? `The tests use names that don't exist before the fix: ${contract.map((name) => `\`${name}\``).join(', ')}. Name each one and say what it should do, or no one can pass.` : 'Everything the tests use already exists before the fix.'}
- Don't paste the tests. One to five sentences of plain text, no headings.

Write only the description, into a file named ${DRAFT_FILE} in the current folder. Everything you need is in this message; there is no repository to read.

The fix's commit message:
<commit>
${commitMessage(config.repoDir, task.fix)}
</commit>

The hidden tests:
${tests}
`;
}

export interface DraftResult {
  prompt: string;
  usage: Usage;
  /** `lintTask` on the drafted prompt: review these before using it. */
  warnings: TaskWarning[];
}

/**
 * Draft a task's prompt with the user's own agent (`runner`), in an empty folder so it can't read
 * the fix from the repository. A draft to review, not a finished prompt: spoilers and missing
 * contracts are checked again on the result.
 */
export async function draftPrompt(
  config: ResolvedConfig,
  task: Task,
  {
    runner: runnerName,
    model,
    timeoutMs = 300_000,
  }: {
    runner: string;
    model?: string;
    timeoutMs?: number;
  },
): Promise<DraftResult> {
  let runner: ReturnType<typeof getRunner>;
  try {
    runner = getRunner(runnerName, config);
  } catch (error) {
    throw new TasksError((error as Error).message);
  }
  const found = await runner.detect();
  if (!found.available)
    throw new TasksError(`The "${runnerName}" agent isn't installed (or isn't on PATH).`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hindsight-draft-'));
  try {
    // An empty repository: some agents (Codex) refuse to work outside one.
    spawnSync('git', ['init', '-q', '--template='], { cwd: dir });
    const result = await runner.run({
      config,
      task,
      cwd: dir,
      prompt: draftingPrompt(config, task),
      ...(model ? { model } : {}),
      timeoutMs,
      extraArgs: [],
    });
    if (result.timedOut) throw new TasksError('Drafting the prompt timed out.');
    if (result.error) throw new TasksError(`Drafting the prompt failed: ${result.error}`);
    const file = path.join(dir, DRAFT_FILE);
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const prompt = text
      .trim()
      .replace(/^```\w*\n([\s\S]*?)\n```$/, '$1')
      .trim();
    if (!prompt)
      throw new TasksError(
        `The agent wrote no ${DRAFT_FILE}. Write the prompt yourself with --prompt.`,
      );
    const warnings = lintTask(config, TaskSchema.parse({ ...task, prompt }));
    return { prompt, usage: result.usage, warnings };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
