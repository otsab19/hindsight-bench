import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runBench } from '../src/run.js';
import { commitFiles } from '../src/sandbox/git.js';
import { createSandbox, removeLiveSandboxes } from '../src/sandbox/index.js';
import { draftTask } from '../src/tasks/add.js';
import { TaskSchema } from '../src/tasks/schema.js';
import { execShell, killRunningProcesses } from '../src/util/exec.js';
import { validateTasks } from '../src/validate.js';
import { agentScript, jsSlugRepo, makeRepo, testConfig } from './helpers.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const CHECKS = [
  { name: 'hidden-tests', run: 'node --test {hiddenTests}', failureMode: 'hidden_test_fail' },
];

function gitIn(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/** Point git at a global config for the rest of the test (as a user's ~/.gitconfig would be). */
function withGlobalGitConfig(lines: string): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hindsight-global-'));
  const file = path.join(dir, 'gitconfig');
  fs.writeFileSync(file, lines);
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = file;
  cleanups.push(() => {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

describe('sandbox isolation', () => {
  it('keeps folders that .gitattributes marks export-ignore', async () => {
    const fixture = jsSlugRepo();
    cleanups.push(fixture.repo.cleanup);
    const preFix = fixture.repo.commit({ '.gitattributes': 'test/ export-ignore\n' }, 'attrs');
    const config = testConfig(fixture.repo.dir, { checks: CHECKS });
    const task = TaskSchema.parse({ ...fixture.task, preFix });
    const sandbox = await createSandbox({ config, task });
    cleanups.push(sandbox.remove);
    expect(fs.existsSync(path.join(sandbox.dir, 'test/basic.test.mjs'))).toBe(true);
    // The repository's own index and working tree are untouched.
    expect(gitIn(fixture.repo.dir, ['status', '--porcelain'])).toBe('');
  });

  it("tracks files the repo's .gitignore matches but that were committed anyway", async () => {
    const repo = makeRepo();
    cleanups.push(repo.cleanup);
    repo.commit({ 'src/table.gen.js': 'export const table = [];\n' }, 'generated table');
    const preFix = repo.commit({ '.gitignore': '*.gen.js\n' }, 'ignore generated files');
    const config = testConfig(repo.dir, { checks: CHECKS });
    const task = TaskSchema.parse({
      id: 'gen',
      title: 'gen',
      preFix,
      fix: preFix,
      hiddenTests: ['test/x.test.mjs'],
      prompt: 'p',
    });
    const sandbox = await createSandbox({ config, task });
    cleanups.push(sandbox.remove);
    fs.writeFileSync(path.join(sandbox.dir, 'src/table.gen.js'), 'export const table = [1];\n');
    expect(gitIn(sandbox.dir, ['status', '--porcelain'])).toBe('M src/table.gen.js');
  });

  it("ignores the user's global hooks, ignore file and line-ending settings", async () => {
    const fixture = jsSlugRepo();
    cleanups.push(fixture.repo.cleanup);
    const hooks = fs.mkdtempSync(path.join(os.tmpdir(), 'hindsight-hooks-'));
    cleanups.push(() => fs.rmSync(hooks, { recursive: true, force: true }));
    fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\necho "hook ran" >&2\nexit 1\n', {
      mode: 0o755,
    });
    const excludes = path.join(hooks, 'excludes');
    fs.writeFileSync(excludes, 'helper.js\n');
    withGlobalGitConfig(
      `[core]\n\thooksPath = ${hooks}\n\texcludesFile = ${excludes}\n\tautocrlf = true\n`,
    );
    const helper = `import fs from 'node:fs';
fs.writeFileSync('src/helper.js', 'export const lower = (text) => text.toLowerCase();\\n');
fs.writeFileSync('src/slug.js', "import { lower } from './helper.js';\\nexport const slug = (text) => lower(text.trim()).replace(/\\\\s+/g, '-');\\n");`;
    const config = testConfig(fixture.repo.dir, {
      checks: CHECKS,
      runners: { helper: { command: agentScript(fixture.repo.dir, 'helper', helper) } },
    });
    cleanups.push(() => fs.rmSync(config.resultsDir, { recursive: true, force: true }));
    const task = TaskSchema.parse(fixture.task);
    const [record] = (await runBench({ config, tasks: [task], variants: [{ runner: 'helper' }] }))
      .records;
    expect(record).toMatchObject({
      passed: true,
      changedFiles: ['src/helper.js', 'src/slug.js'],
    });
  });
});

describe('fix commits', () => {
  it('reads a merge commit as everything its branch changed', async () => {
    const fixture = jsSlugRepo();
    cleanups.push(fixture.repo.cleanup);
    const { dir } = fixture.repo;
    // Rebuild the fix as a branch merged with --no-ff: main's first parent is the unfixed code.
    gitIn(dir, ['reset', '-q', '--hard', fixture.preFix]);
    gitIn(dir, ['checkout', '-q', '-b', 'fix-branch']);
    gitIn(dir, ['cherry-pick', fixture.fix]);
    gitIn(dir, ['checkout', '-q', 'main']);
    gitIn(dir, ['merge', '-q', '--no-ff', '-m', 'Merge fix-branch', 'fix-branch']);
    const merge = gitIn(dir, ['rev-parse', 'HEAD']);

    expect(commitFiles(dir, merge).map((file) => file.path)).toEqual([
      'docs/changelog.md',
      'src/slug.js',
      'test/slug.test.mjs',
    ]);
    const config = testConfig(dir, { checks: CHECKS, gold: { ignore: ['docs/'] } });
    const drafted = draftTask(config, { fix: merge, id: 'merged' });
    expect(drafted).toMatchObject({
      preFix: fixture.preFix.slice(0, 12),
      hiddenTests: ['test/slug.test.mjs'],
    });
    const [result] = await validateTasks({
      config,
      tasks: [TaskSchema.parse({ ...drafted, prompt: 'Slugs keep upper case.' })],
    });
    expect(result?.verdict).toBe('ok');
  });
});

describe('interrupting a run', () => {
  it('kills commands still running, with everything they started', async () => {
    const started = Date.now();
    const pending = execShell('sleep 30 & sleep 30; wait', { cwd: os.tmpdir(), timeoutMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    killRunningProcesses();
    const result = await pending;
    expect(result.exitCode).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('removes sandboxes still in use, but not kept ones', async () => {
    const fixture = jsSlugRepo();
    cleanups.push(fixture.repo.cleanup);
    const config = testConfig(fixture.repo.dir, { checks: CHECKS });
    const task = TaskSchema.parse(fixture.task);
    const inUse = await createSandbox({ config, task });
    const kept = await createSandbox({ config, task });
    kept.keep();
    cleanups.push(kept.remove, inUse.remove);
    removeLiveSandboxes();
    expect(fs.existsSync(inUse.dir)).toBe(false);
    expect(fs.existsSync(kept.dir)).toBe(true);
  });
});
