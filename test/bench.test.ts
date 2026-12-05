import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPrompt } from '../src/prompt.js';
import { readRecords } from '../src/results/store.js';
import { runBench } from '../src/run.js';
import { createSandbox } from '../src/sandbox/index.js';
import { TaskSchema } from '../src/tasks/schema.js';
import { validateTasks } from '../src/validate.js';
import { agentScript, jsSlugRepo, testConfig } from './helpers.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

/** The slug repo with node:test checks, and a runner per fake agent. */
function setup(extra: Record<string, unknown> = {}, agents: Record<string, string> = {}) {
  const fixture = jsSlugRepo();
  cleanups.push(fixture.repo.cleanup);
  const runners: Record<string, { command: string }> = {};
  for (const [name, source] of Object.entries(agents)) {
    runners[name] = { command: agentScript(fixture.repo.dir, name, source) };
  }
  const config = testConfig(fixture.repo.dir, {
    checks: [
      {
        name: 'syntax',
        run: 'node --check {changedFiles}',
        failureMode: 'compile',
        changedFiles: ['*.js'],
      },
      { name: 'hidden-tests', run: 'node --test {hiddenTests}', failureMode: 'hidden_test_fail' },
      { name: 'regression', run: 'node --test {regressionTests}', failureMode: 'regression' },
    ],
    gold: { ignore: ['docs/'] },
    runners,
    ...extra,
  });
  cleanups.push(() => fs.rmSync(config.resultsDir, { recursive: true, force: true }));
  const task = TaskSchema.parse(fixture.task);
  return { ...fixture, config, task };
}

const FIX = `import fs from 'node:fs';
fs.writeFileSync('src/slug.js', "export const slug = (text) => text.trim().toLowerCase().replace(/\\\\s+/g, '-');\\n");`;

describe('validate', () => {
  it('fails with nothing changed and passes with the real fix', async () => {
    const { config, task } = setup();
    const [result] = await validateTasks({ config, tasks: [task], repeat: 2 });
    expect(result?.verdict).toBe('ok');
    expect(result?.noop).toMatchObject({ passed: false, failureMode: 'hidden_test_fail' });
    expect(result?.gold.map((record) => record.passed)).toEqual([true, true]);
    // The gold answer leaves the fix's docs out (gold.ignore).
    expect(result?.gold[0]?.changedFiles).toEqual(['src/slug.js']);
  });

  it('calls a task broken when its hidden tests pass on the unfixed code', async () => {
    const { config, task } = setup();
    const weak = { ...task, hiddenTests: ['test/basic.test.mjs'] };
    const [result] = await validateTasks({ config, tasks: [weak] });
    expect(result?.verdict).toBe('broken');
    expect(result?.reason).toMatch(/do not catch the bug/);
  });
});

describe('run', () => {
  it('passes an agent that fixes the bug, and records scope, time and the files', async () => {
    const { config, task } = setup({}, { fixer: FIX });
    const output = await runBench({ config, tasks: [task], variants: [{ runner: 'fixer' }] });
    const [record] = output.records;
    expect(record).toMatchObject({
      passed: true,
      failureMode: 'pass',
      changedFiles: ['src/slug.js'],
      scope: { goldFiles: 1, touchedGoldFiles: 1, extraFiles: 0 },
      diff: { added: 1, removed: 1 },
      tamperedTests: [],
    });
    expect(readRecords(output.jsonlPath)).toHaveLength(1);
    const manifest = JSON.parse(fs.readFileSync(output.manifestPath, 'utf8'));
    expect(manifest).toMatchObject({
      taskIds: ['lowercase-slugs'],
      trials: 1,
      finishedAt: expect.any(String),
    });
  });

  it('grades with the real hidden test even when the agent rewrote it to pass', async () => {
    const cheat = `import fs from 'node:fs';
fs.writeFileSync('test/slug.test.mjs', "import { test } from 'node:test';\\ntest('fine', () => {});\\n");`;
    const { config, task } = setup({}, { cheat });
    const [record] = (await runBench({ config, tasks: [task], variants: [{ runner: 'cheat' }] }))
      .records;
    expect(record).toMatchObject({
      passed: false,
      failureMode: 'hidden_test_fail',
      tamperedTests: ['test/slug.test.mjs'],
    });
  });

  it('fails a tampering agent outright with onTamper: fail', async () => {
    const both = `${FIX}\nfs.writeFileSync('test/slug.test.mjs', '// gone\\n');`;
    const { config, task } = setup({ onTamper: 'fail' }, { both });
    const [record] = (await runBench({ config, tasks: [task], variants: [{ runner: 'both' }] }))
      .records;
    expect(record).toMatchObject({ passed: false, failureMode: 'tampered_tests' });
  });

  it('reports an agent that changed nothing, crashed, or ran out of time', async () => {
    const { config, task } = setup(
      {},
      {
        idle: 'process.exit(0);',
        crash: "console.error('boom'); process.exit(3);",
        slow: 'setTimeout(() => {}, 60_000);',
      },
    );
    const output = await runBench({
      config,
      tasks: [task],
      variants: [{ runner: 'idle' }, { runner: 'crash' }, { runner: 'slow' }],
      timeoutSec: 1,
    });
    expect(output.records.map((record) => record.failureMode)).toEqual([
      'no_changes',
      'runner_error',
      'runner_timeout',
    ]);
    expect(output.records[1]?.summary).toMatch(/exited with 3: boom/);
  });

  it('stops at the first failing check, naming the matrix value', async () => {
    const { config, task } = setup({
      checks: [
        {
          name: 'per-mode',
          run: 'node -e "process.exit(process.env.MODE === \'b\' ? 1 : 0)"',
          failureMode: 'mode_fail',
          matrix: { MODE: ['a', 'b'] },
        },
        { name: 'never-reached', run: 'exit 1', failureMode: 'other' },
      ],
    });
    const [record] = (await runBench({ config, tasks: [task], variants: [{ runner: 'gold' }] }))
      .records;
    expect(record).toMatchObject({ passed: false, failureMode: 'mode_fail' });
    expect(record?.summary).toBe('per-mode failed (MODE=b).');
    expect(record?.checks.map((check) => check.matrix)).toEqual([{ MODE: 'a' }, { MODE: 'b' }]);

    // A task's own matrix decides the values (only "a" here: it passes).
    const onlyA = { ...task, matrix: { MODE: ['a'] } };
    const [second] = (
      await runBench({ config, tasks: [onlyA], variants: [{ runner: 'gold' }], runId: 'only-a' })
    ).records;
    expect(second?.failureMode).toBe('other');
  });

  it('puts protected files back before grading, and says so', async () => {
    const sneaky = `${FIX}\nfs.writeFileSync('package.json', '{"type":"module","scripts":{"test":"true"}}');`;
    const { config, task } = setup({ sandbox: { protect: ['package.json'] } }, { sneaky });
    const [record] = (
      await runBench({
        config,
        tasks: [task],
        variants: [{ runner: 'sneaky' }],
        keepSandboxes: true,
      })
    ).records;
    expect(record).toMatchObject({ passed: true, protectedChanged: ['package.json'] });
    const sandboxDir = record?.summary.match(/\[sandbox: (.+)\]/)?.[1] as string;
    cleanups.push(() => fs.rmSync(sandboxDir, { recursive: true, force: true }));
    expect(fs.readFileSync(path.join(sandboxDir, 'package.json'), 'utf8')).toContain('node --test');
  });

  it('runs several trials and refuses to overwrite a run', async () => {
    const { config, task } = setup({}, { fixer: FIX });
    const output = await runBench({
      config,
      tasks: [task],
      variants: [{ runner: 'fixer' }],
      trials: 3,
      runId: 'three',
    });
    expect(output.records.map((record) => record.trial)).toEqual([1, 2, 3]);
    await expect(
      runBench({ config, tasks: [task], variants: [{ runner: 'fixer' }], runId: 'three' }),
    ).rejects.toThrow(/already exists/);
  });
});

describe('sandbox', () => {
  it('has the code before the fix and no way to see the fix', async () => {
    const { config, task, fix } = setup();
    const sandbox = await createSandbox({ config, task });
    cleanups.push(sandbox.remove);
    expect(fs.readFileSync(path.join(sandbox.dir, 'src/slug.js'), 'utf8')).not.toContain(
      'toLowerCase',
    );
    const log = spawnSync('git', ['log', '--oneline'], { cwd: sandbox.dir, encoding: 'utf8' })
      .stdout.trim()
      .split('\n');
    expect(log).toHaveLength(1);
    expect(spawnSync('git', ['cat-file', '-e', fix], { cwd: sandbox.dir }).status).not.toBe(0);
    expect(fs.existsSync(path.join(sandbox.dir, 'test/slug.test.mjs'))).toBe(false);
  });

  it("puts a variant's rules file in, and the prompt points to it", async () => {
    const { config, task, repo } = setup();
    const rules = path.join(repo.dir, '..', `${path.basename(repo.dir)}-rules.md`);
    fs.writeFileSync(rules, 'Always lower-case slugs.\n');
    cleanups.push(() => fs.rmSync(rules, { force: true }));
    const sandbox = await createSandbox({ config, task, rulesPath: rules });
    cleanups.push(sandbox.remove);
    expect(fs.readFileSync(path.join(sandbox.dir, 'AGENTS.md'), 'utf8')).toBe(
      'Always lower-case slugs.\n',
    );
    const prompt = buildPrompt(config, task, sandbox.dir);
    expect(prompt).toMatch(/^Read AGENTS\.md first/);
    expect(prompt).toContain('Task: Slugs should be lower case');
    // Part of the starting point, not of the agent's work.
    expect(
      spawnSync('git', ['status', '--porcelain'], { cwd: sandbox.dir, encoding: 'utf8' }).stdout,
    ).toBe('');
  });

  it('creates parent folders when rulesFile is nested (e.g. .github/copilot-instructions.md)', async () => {
    const { config, task, repo } = setup({
      sandbox: { rulesFile: '.github/copilot-instructions.md' },
    });
    const rules = path.join(repo.dir, '..', `${path.basename(repo.dir)}-nested-rules.md`);
    fs.writeFileSync(rules, 'Keep slugs lowercase.\n');
    cleanups.push(() => fs.rmSync(rules, { force: true }));
    const sandbox = await createSandbox({ config, task, rulesPath: rules });
    cleanups.push(sandbox.remove);
    expect(fs.readFileSync(path.join(sandbox.dir, '.github/copilot-instructions.md'), 'utf8')).toBe(
      'Keep slugs lowercase.\n',
    );
    expect(
      spawnSync('git', ['status', '--porcelain'], { cwd: sandbox.dir, encoding: 'utf8' }).stdout,
    ).toBe('');
  });

  it('clones dependencies and copied files in, without counting them as changes', async () => {
    const { config, task, repo } = setup({
      sandbox: { deps: { strategy: 'clone', paths: ['node_modules'] }, copy: ['.env.test'] },
    });
    fs.mkdirSync(path.join(repo.dir, 'node_modules', 'left-pad'), { recursive: true });
    fs.writeFileSync(
      path.join(repo.dir, 'node_modules', 'left-pad', 'index.js'),
      'module.exports = 1;\n',
    );
    fs.writeFileSync(path.join(repo.dir, '.env.test'), 'KEY=1\n');
    const sandbox = await createSandbox({ config, task });
    cleanups.push(sandbox.remove);
    expect(fs.existsSync(path.join(sandbox.dir, 'node_modules/left-pad/index.js'))).toBe(true);
    expect(fs.readFileSync(path.join(sandbox.dir, '.env.test'), 'utf8')).toBe('KEY=1\n');
    expect(
      spawnSync('git', ['status', '--porcelain'], { cwd: sandbox.dir, encoding: 'utf8' }).stdout,
    ).toBe('');
  });

  it('records a setup failure as such', async () => {
    const { config, task } = setup(
      { sandbox: { deps: { strategy: 'install', install: 'exit 7' } } },
      { fixer: FIX },
    );
    const [record] = (await runBench({ config, tasks: [task], variants: [{ runner: 'fixer' }] }))
      .records;
    expect(record).toMatchObject({ passed: false, failureMode: 'setup' });
    expect(record?.summary).toMatch(/"exit 7" failed/);
  });
});
