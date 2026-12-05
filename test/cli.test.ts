import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { loadConfig } from '../src/config/load.js';
import { detectProject, initProject } from '../src/init.js';
import { loadTasks } from '../src/tasks/load.js';
import { jsSlugRepo, makeRepo } from './helpers.js';

let output: string[] = [];
let errors: string[] = [];
const cleanups: Array<() => void> = [];

beforeEach(() => {
  output = [];
  errors = [];
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation((...args) => output.push(args.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(args.join(' ')));
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe('init', () => {
  it('detects JS/TS, Python and Go projects', () => {
    const repo = makeRepo();
    cleanups.push(repo.cleanup);
    repo.commit(
      {
        'package.json': JSON.stringify({
          scripts: { typecheck: 'tsc' },
          devDependencies: { vitest: '1', eslint: '9', typescript: '5' },
        }),
        'pyproject.toml': '[project]\nname = "x"\n',
        'go.mod': 'module x\n',
      },
      'start',
    );
    expect(detectProject(repo.dir)).toEqual({
      kinds: ['javascript', 'python', 'go'],
      typescript: true,
      typecheckScript: true,
      testRunner: 'vitest',
      eslint: true,
    });
  });

  it('writes a config that loads, an empty tasks file and the ignore rule; never twice', async () => {
    const repo = makeRepo();
    cleanups.push(repo.cleanup);
    repo.commit({ 'go.mod': 'module x\n' }, 'start');
    expect(initProject(repo.dir).created).toEqual([
      'hindsight.config.mjs',
      'bench/tasks.json',
      '.gitignore (bench/results/)',
    ]);
    const config = await loadConfig({ cwd: repo.dir });
    expect(config.checks.map((check) => check.run)).toEqual([
      'go build ./...',
      'go vet ./...',
      'go test {hiddenTestDirs}',
      'go test {regressionTestDirs}',
    ]);
    expect(loadTasks(config.tasksPath)).toEqual([]);
    expect(initProject(repo.dir).created).toEqual([]);
    expect(
      fs.readFileSync(path.join(repo.dir, '.gitignore'), 'utf8').match(/bench\/results\//g),
    ).toHaveLength(1);
  });
});

describe('the hindsight command', () => {
  function project() {
    const fixture = jsSlugRepo();
    cleanups.push(fixture.repo.cleanup);
    const configPath = path.join(fixture.repo.dir, 'hindsight.config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        tasks: 'bench/tasks.json',
        results: 'bench/results',
        testFiles: ['test/**'],
        checks: [
          {
            name: 'hidden-tests',
            run: 'node --test {hiddenTests}',
            failureMode: 'hidden_test_fail',
          },
        ],
        gold: { ignore: ['docs/'] },
      }),
    );
    return { ...fixture, configPath };
  }

  it('adds a task from a fix commit, validates it, runs it and reports', async () => {
    const { fix, preFix, configPath, repo } = project();

    await main(['task', 'add', fix, '--config', configPath, '--category', 'strings']);
    const [task] = loadTasks(path.join(repo.dir, 'bench/tasks.json'));
    expect(task).toMatchObject({
      id: 'slugs-are-lower-case',
      title: 'fix: slugs are lower case',
      category: 'strings',
      preFix: preFix.slice(0, 12),
      fix: fix.slice(0, 12),
      hiddenTests: ['test/slug.test.mjs'],
    });
    expect(task?.prompt).toMatch(/^TODO/);

    await main(['validate', '--config', configPath]);
    expect(output.join('\n')).toMatch(/OK +slugs-are-lower-case/);
    expect(process.exitCode).toBeUndefined();

    await main([
      'run',
      '--config',
      configPath,
      '--runner',
      'gold',
      '--run-id',
      'gold-run',
      '--min-pass-rate',
      '1',
    ]);
    expect(output.join('\n')).toMatch(/PASS slugs-are-lower-case/);
    expect(process.exitCode).toBeUndefined();
    const report = fs.readFileSync(path.join(repo.dir, 'bench/results/gold-run.md'), 'utf8');
    expect(report).toContain('| Pass rate | **100.0%**');

    await main([
      'run',
      '--config',
      configPath,
      '--runner',
      'noop',
      '--run-id',
      'noop-run',
      '--compare',
      path.join(repo.dir, 'bench/results/gold-run.jsonl'),
      '--min-pass-rate',
      '0.5',
    ]);
    expect(process.exitCode).toBe(1);
    expect(output.join('\n')).toMatch(/No significant difference: -100 pts pass rate/);

    output = [];
    await main(['report', path.join(repo.dir, 'bench/results/noop-run.jsonl')]);
    expect(output.join('')).toContain('| no_changes | 1 |');
  });

  it('explains mistakes instead of crashing', async () => {
    const { configPath } = project();
    await main(['run', '--config', configPath]);
    expect(errors.join('\n')).toMatch(/Which agent\?/);
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    await main(['run', '--config', configPath, '--runner', 'nobody']);
    expect(errors.join('\n')).toMatch(/No tasks file|Unknown runner/);

    process.exitCode = undefined;
    await main(['run', '--config', configPath, '--runner', 'gold', '--trials', '2.5']);
    expect(errors.join('\n')).toMatch(/--trials must be a whole number/);
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    await main(['validate', '--config', configPath, '--concurrency', '0']);
    expect(errors.join('\n')).toMatch(/--concurrency must be a whole number/);
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    await main(['frobnicate']);
    expect(errors.join('\n')).toMatch(/Unknown command "frobnicate"/);
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    errors = [];
    await main(['report', '/no/such/run.jsonl']);
    expect(errors.join('\n')).toMatch(/not found/i);
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    errors = [];
    await main(['compare', '/no/such/a.jsonl', '/no/such/b.jsonl']);
    expect(errors.join('\n')).toMatch(/not found/i);
    expect(process.exitCode).toBe(2);
  });

  it('prints help and the version', async () => {
    await main(['--help']);
    expect(output.join('')).toMatch(/Usage: hindsight <command>/);
    await main(['--version']);
    expect(output.join('\n')).toContain('0.1.0');
  });
});
