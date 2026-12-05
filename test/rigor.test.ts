import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { loadConfig } from '../src/config/load.js';
import { DEFAULT_CHECK_ENV, presets } from '../src/config/presets.js';
import { initProject } from '../src/init.js';
import { checkComparability } from '../src/report/comparability.js';
import { htmlReport } from '../src/report/html.js';
import { runReport } from '../src/report/markdown.js';
import { summarize } from '../src/report/summary.js';
import { readManifest, readRecords } from '../src/results/store.js';
import { runBench } from '../src/run.js';
import { lintPromptDrift, lintRulesFile, lintTask } from '../src/tasks/lint.js';
import { loadTasksFile, saveTasks, taskFingerprint } from '../src/tasks/load.js';
import { TaskSchema } from '../src/tasks/schema.js';
import { validateTasks } from '../src/validate.js';
import { agentScript, jsSlugRepo, makeRepo, testConfig } from './helpers.js';

const cleanups: Array<() => void> = [];
let stdout: string[] = [];
let stderr: string[] = [];

beforeEach(() => {
  stdout = [];
  stderr = [];
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation((...args) => stdout.push(args.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...args) => stderr.push(args.join(' ')));
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe('Phase 1: fingerprints, suite metadata, locale pinning, resume, comparability, grade concurrency', () => {
  it('pins TZ=UTC and LANG=en_US.UTF-8 in test presets and init config', async () => {
    expect(presets.jest().env).toEqual(DEFAULT_CHECK_ENV);
    expect(presets.vitest().env).toEqual(DEFAULT_CHECK_ENV);
    expect(presets.nodeTest().env).toEqual(DEFAULT_CHECK_ENV);
    expect(presets.pytest().env).toEqual(DEFAULT_CHECK_ENV);
    expect(presets.goTest().env).toEqual(DEFAULT_CHECK_ENV);

    const repo = makeRepo();
    cleanups.push(repo.cleanup);
    repo.commit({ 'package.json': JSON.stringify({ devDependencies: { vitest: '1' } }) }, 'init');
    initProject(repo.dir);
    const config = await loadConfig({ cwd: repo.dir });
    const hidden = config.checks.find((c) => c.name === 'hidden-tests');
    expect(hidden?.env).toEqual({ TZ: 'UTC', LANG: 'en_US.UTF-8' });
  });

  it('records taskHash, timeoutSec, checksEnv, suite, and prompts; changes taskHash on edits', async () => {
    const fixture = jsSlugRepo();
    cleanups.push(fixture.repo.cleanup);
    const config = testConfig(fixture.repo.dir, {
      checks: [
        {
          name: 'hidden-tests',
          run: 'node --test {hiddenTests}',
          failureMode: 'hidden_test_fail',
          env: { TZ: 'UTC', LANG: 'en_US.UTF-8' },
        },
      ],
    });
    const task = TaskSchema.parse({ ...fixture.task, split: 'holdout' });
    const suite = { name: 'slug-suite', version: '1.0.0' };
    saveTasks(config.tasksPath, [task], suite);
    expect(loadTasksFile(config.tasksPath).suite).toEqual(suite);

    const hashA = taskFingerprint(config, task);
    const hashPromptChanged = taskFingerprint(
      config,
      TaskSchema.parse({ ...task, prompt: `${task.prompt} Extra hint.` }),
    );
    expect(hashA).not.toBe(hashPromptChanged);

    const output = await runBench({
      config,
      tasks: [task],
      variants: [{ runner: 'gold' }],
      timeoutSec: 120,
      suite,
      runId: 'meta-run',
    });
    const [rec] = output.records;
    expect(rec?.taskHash).toBe(hashA);
    expect(rec?.timeoutSec).toBe(120);
    expect(rec?.checksEnv).toEqual({ 'hidden-tests': { LANG: 'en_US.UTF-8', TZ: 'UTC' } });
    expect(rec?.split).toBe('holdout');

    const manifest = readManifest(output.jsonlPath);
    expect(manifest?.suite).toEqual(suite);
    expect(manifest?.prompts?.[task.id]).toBe(task.prompt);
  });

  it('refuses to compare runs that differ in suite, taskHash, timeout, env, or concurrency, unless --allow-changes is set', async () => {
    const fixture = jsSlugRepo();
    cleanups.push(fixture.repo.cleanup);
    const configA = testConfig(fixture.repo.dir, {
      checks: [
        {
          name: 'hidden-tests',
          run: 'node --test {hiddenTests}',
          failureMode: 'hidden_test_fail',
          env: { TZ: 'UTC' },
        },
      ],
    });
    const configB = testConfig(fixture.repo.dir, {
      checks: [
        {
          name: 'hidden-tests',
          run: 'node --test {hiddenTests}',
          failureMode: 'hidden_test_fail',
          env: { TZ: 'Europe/London' },
        },
      ],
    });
    const taskA = TaskSchema.parse(fixture.task);
    const taskB = TaskSchema.parse({ ...fixture.task, prompt: 'Rewritten prompt after failure' });

    const runA = await runBench({
      config: configA,
      tasks: [taskA],
      variants: [{ runner: 'gold' }],
      timeoutSec: 120,
      concurrency: 1,
      suite: { name: 'core', version: '1' },
      runId: 'run-a',
    });
    const runB = await runBench({
      config: configB,
      tasks: [taskB],
      variants: [{ runner: 'gold' }],
      timeoutSec: 300,
      concurrency: 2,
      suite: { name: 'core', version: '2' },
      runId: 'run-b',
    });

    const report = checkComparability(runA.records, runB.records, {
      baseManifest: readManifest(runA.jsonlPath),
      nextManifest: readManifest(runB.jsonlPath),
    });
    expect(report.comparable).toBe(false);
    expect(report.blocking.map((i) => i.field).sort()).toEqual([
      'concurrency',
      'env',
      'suite',
      'taskHash',
      'timeout',
    ]);

    // CLI refuses with exit 2.
    await main(['compare', runA.jsonlPath, runB.jsonlPath]);
    expect(process.exitCode).toBe(2);
    expect(stderr.join('\n')).toContain('not comparable');
    expect(stderr.join('\n')).toContain('--allow-changes');

    // Overriding with --allow-changes succeeds and prints notes in reports.
    process.exitCode = undefined;
    stderr = [];
    stdout = [];
    await main(['report', runB.jsonlPath, '--compare', runA.jsonlPath, '--allow-changes', 'all']);
    expect(process.exitCode).toBeUndefined();
    expect(stdout.join('')).toContain('Comparability override');

    stdout = [];
    await main([
      'report',
      runB.jsonlPath,
      '--html',
      '--compare',
      runA.jsonlPath,
      '--allow-changes',
      'suite,taskHash,timeout,env,concurrency',
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(stdout.join('')).toContain('class="notice"');
    expect(stdout.join('')).toContain('Comparability override');
  });

  it('resumes an unfinished run without repeating completed attempts, and refuses if anything drifted', async () => {
    const fixture = jsSlugRepo();
    cleanups.push(fixture.repo.cleanup);
    const counterFile = path.join(fixture.repo.dir, '.agent-calls');
    const runner = agentScript(
      fixture.repo.dir,
      'counting-fixer',
      `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(counterFile)}, 'call\\n');
fs.writeFileSync('src/slug.js', "export const slug = (text) => text.trim().toLowerCase().replace(/\\\\s+/g, '-');\\n");`,
    );
    const config = testConfig(fixture.repo.dir, {
      checks: [presets.nodeTest()],
      runners: { fixer: { command: runner } },
    });
    const task = TaskSchema.parse(fixture.task);

    // Run 1 trial first.
    const first = await runBench({
      config,
      tasks: [task],
      variants: [{ runner: 'fixer' }],
      trials: 1,
      runId: 'resumable',
    });
    expect(first.records).toHaveLength(1);
    expect(fs.readFileSync(counterFile, 'utf8').trim().split('\n')).toHaveLength(1);

    // Resume to 2 trials: only trial #2 runs!
    const resumed = await runBench({
      config,
      tasks: [task],
      variants: [{ runner: 'fixer' }],
      trials: 2,
      resume: first.jsonlPath,
    });
    expect(resumed.records).toHaveLength(2);
    expect(readRecords(first.jsonlPath)).toHaveLength(2);
    expect(fs.readFileSync(counterFile, 'utf8').trim().split('\n')).toHaveLength(2);

    // Now change the prompt and try to resume: must refuse!
    const mutated = TaskSchema.parse({ ...task, prompt: 'Different prompt!' });
    await expect(
      runBench({
        config,
        tasks: [mutated],
        variants: [{ runner: 'fixer' }],
        trials: 3,
        resume: first.jsonlPath,
      }),
    ).rejects.toThrow(/Cannot resume[\s\S]*taskHash/);
  });

  it('runs agents concurrently while serializing grading at gradeConcurrency: 1', async () => {
    const fixture = jsSlugRepo();
    cleanups.push(fixture.repo.cleanup);
    const { dir } = fixture.repo;
    const pre2 = fixture.fix;
    const fix2 = fixture.repo.commit(
      {
        'src/other.js': 'export const ok = true;\n',
        'test/other.test.mjs':
          "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { ok } from '../src/other.js';\ntest('ok', () => assert.equal(ok, true));\n",
      },
      'fix: add ok',
    );
    const lockFile = path.join(dir, '.grade-lock');
    const overlapFile = path.join(dir, '.grade-overlap');
    // Check detects if two grading runs ever execute at the exact same time.
    const gradeCheck = agentScript(
      dir,
      'serial-check',
      `import fs from 'node:fs';
if (fs.existsSync(${JSON.stringify(lockFile)})) {
  fs.writeFileSync(${JSON.stringify(overlapFile)}, 'OVERLAP');
}
fs.writeFileSync(${JSON.stringify(lockFile)}, String(process.pid));
await new Promise((r) => setTimeout(r, 250));
fs.rmSync(${JSON.stringify(lockFile)}, { force: true });`,
    );
    const config = testConfig(dir, {
      checks: [{ name: 'serial-check', run: gradeCheck, failureMode: 'hidden_test_fail' }],
    });
    const tasks = [
      TaskSchema.parse(fixture.task),
      TaskSchema.parse({
        id: 'task-2',
        title: 'Task 2',
        preFix: pre2,
        fix: fix2,
        hiddenTests: ['test/other.test.mjs'],
        prompt: 'Export ok = true in src/other.js.',
      }),
    ];

    const out = await runBench({
      config,
      tasks,
      variants: [{ runner: 'gold' }],
      concurrency: 2,
      gradeConcurrency: 1,
      runId: 'grade-serial',
    });
    expect(out.records.every((r) => r.passed)).toBe(true);
    expect(fs.existsSync(overlapFile)).toBe(false);
    expect(readManifest(out.jsonlPath)?.gradeConcurrency).toBe(1);
  });
});

describe('Phase 2: hiddenTestOverrides and honest-task lints', () => {
  it('overlays hiddenTestOverrides after hiddenTests and includes them in taskHash and validate', async () => {
    const repo = makeRepo();
    cleanups.push(repo.cleanup);
    const preFix = repo.commit({ 'src/msg.js': 'export const greet = () => "bad";\n' }, 'start');
    const fix = repo.commit(
      {
        'src/msg.js': 'export const greet = () => "Hello, world";\n',
        // Original test is overly strict on exact log wording.
        'test/msg.test.mjs':
          "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { greet } from '../src/msg.js';\ntest('exact', () => assert.equal(greet(), 'Hello, world'));\n",
      },
      'fix: greet properly',
    );
    const config = testConfig(repo.dir, { checks: [presets.nodeTest()] });
    const task = TaskSchema.parse({
      id: 'greet-fix',
      title: 'Greeting returns bad',
      preFix,
      fix,
      hiddenTests: ['test/msg.test.mjs'],
      prompt: 'greet() in src/msg.js returns "bad"; it should return a non-empty greeting.',
    });

    // Exact-text lint flags the unmentioned phrase 'Hello, world'.
    const beforeWarnings = lintTask(config, task);
    expect(beforeWarnings.some((w) => w.kind === 'exact-text')).toBe(true);

    // Loosen the test via hiddenTestOverrides without rewriting git history.
    const overrideRel = 'overrides/msg.test.mjs';
    const overrideAbs = path.join(path.dirname(config.tasksPath), overrideRel);
    fs.mkdirSync(path.dirname(overrideAbs), { recursive: true });
    fs.writeFileSync(
      overrideAbs,
      "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { greet } from '../src/msg.js';\ntest('non-bad greeting', () => assert.notEqual(greet(), 'bad'));\n",
    );
    const overriddenTask = TaskSchema.parse({
      ...task,
      hiddenTestOverrides: { 'test/msg.test.mjs': overrideRel },
    });

    // Warning disappears, taskHash changes, and validate still confirms noop fails / gold passes!
    expect(lintTask(config, overriddenTask).some((w) => w.kind === 'exact-text')).toBe(false);
    expect(taskFingerprint(config, overriddenTask)).not.toBe(taskFingerprint(config, task));
    const [validated] = await validateTasks({ config, tasks: [overriddenTask] });
    expect(validated?.verdict).toBe('ok');
  });

  it('catches strict undefined assertions, post-failure prompt hints, and rules-file leaks', async () => {
    const repo = makeRepo();
    cleanups.push(repo.cleanup);
    const preFix = repo.commit(
      { 'src/check.js': 'export const runCheck = () => false;\n' },
      'start',
    );
    const fix = repo.commit(
      {
        'src/check.js':
          'function secretInternalHelper() { return undefined; }\nexport const runCheck = () => secretInternalHelper();\n',
        'test/check.test.mjs':
          "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { runCheck } from '../src/check.js';\ntest('undef', () => assert.strictEqual(runCheck(), undefined));\n",
      },
      'fix: return undefined',
    );
    const config = testConfig(repo.dir, { checks: [presets.nodeTest()] });
    const task = TaskSchema.parse({
      id: 'check-undef',
      title: 'runCheck returns false',
      preFix,
      fix,
      hiddenTests: ['test/check.test.mjs'],
      prompt: 'runCheck() in src/check.js returns false when nothing was queried.',
    });

    // 1. Strict undefined warning.
    const warnings = lintTask(config, task);
    expect(warnings.some((w) => w.kind === 'exact-text' && w.message.includes('undefined'))).toBe(
      true,
    );

    // 2. Post-failure prompt drift lint (`task lint --since`).
    const failedRun = await runBench({
      config,
      tasks: [task],
      variants: [{ runner: 'noop' }],
      runId: 'failed-baseline',
    });
    const editedTask = TaskSchema.parse({
      ...task,
      prompt: `${task.prompt} Make sure it returns undefined using secretInternalHelper.`,
    });
    const driftWarnings = lintPromptDrift(config, [editedTask], failedRun.jsonlPath);
    expect(driftWarnings).toHaveLength(1);
    expect(driftWarnings[0]?.kind).toBe('post-failure-hint');
    expect(driftWarnings[0]?.message).toContain('secretInternalHelper');

    // 3. Rules file leak lint (`task lint --rules`).
    const rulesFile = path.join(repo.dir, 'AGENTS.leaked.md');
    fs.writeFileSync(rulesFile, '# Rules\nAlways call secretInternalHelper when fixing checks.\n');
    const ruleWarnings = lintRulesFile(config, [task], rulesFile);
    expect(ruleWarnings).toHaveLength(1);
    expect(ruleWarnings[0]?.kind).toBe('rules-leak');
    expect(ruleWarnings[0]?.message).toContain('secretInternalHelper');

    // 4. End-to-end `hindsight task lint --since <run> --rules <file>` CLI command.
    const cfgPath = path.join(repo.dir, 'hindsight.config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        tasks: 'bench/tasks.json',
        results: '.bench-results',
        checks: config.checks,
      }),
    );
    saveTasks(config.tasksPath, [editedTask]);
    stdout = [];
    await main([
      'task',
      'lint',
      '--config',
      cfgPath,
      '--since',
      failedRun.jsonlPath,
      '--rules',
      rulesFile,
    ]);
    expect(process.exitCode).toBeUndefined();
    const out = stdout.join('\n');
    expect(out).toContain('(post-failure-hint)');
    expect(out).toContain('(rules-leak)');
  });
});

describe('Phase 3: dev/holdout splits and task suggest --since-last-run', () => {
  it('reports dev and holdout separately and compares holdout by default', async () => {
    const fixture = jsSlugRepo();
    cleanups.push(fixture.repo.cleanup);
    const pre2 = fixture.fix;
    const fix2 = fixture.repo.commit(
      {
        'src/add.js': 'export const add = (a, b) => a + b;\n',
        'test/add.test.mjs':
          "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from '../src/add.js';\ntest('add', () => assert.equal(add(1, 2), 3));\n",
      },
      'fix: add numbers',
    );
    const config = testConfig(fixture.repo.dir, { checks: [presets.nodeTest()] });
    const devTask = TaskSchema.parse({ ...fixture.task, split: 'dev' });
    const holdoutTask = TaskSchema.parse({
      id: 'add-fix',
      title: 'add fails',
      preFix: pre2,
      fix: fix2,
      hiddenTests: ['test/add.test.mjs'],
      prompt: 'Export add(a, b) in src/add.js.',
      split: 'holdout',
    });

    // Base fails both; next fixes dev ONLY (still fails holdout).
    const devOnlyFixer = agentScript(
      fixture.repo.dir,
      'dev-only',
      `import fs from 'node:fs';
if (fs.existsSync('src/slug.js')) {
  fs.writeFileSync('src/slug.js', "export const slug = (text) => text.trim().toLowerCase().replace(/\\\\s+/g, '-');\\n");
}`,
    );
    const configWithAgent = testConfig(fixture.repo.dir, {
      checks: [presets.nodeTest()],
      runners: { devOnly: { command: devOnlyFixer } },
    });

    const base = await runBench({
      config: configWithAgent,
      tasks: [devTask, holdoutTask],
      variants: [{ runner: 'noop' }],
      runId: 'split-base',
    });
    const next = await runBench({
      config: configWithAgent,
      tasks: [devTask, holdoutTask],
      variants: [{ runner: 'devOnly' }],
      runId: 'split-next',
    });

    const summary = summarize(next.records);
    expect(summary.bySplit).toEqual({
      dev: { trials: 1, passed: 1, tasks: 1, tasksSolved: 1 },
      holdout: { trials: 1, passed: 0, tasks: 1, tasksSolved: 0 },
    });

    const md = runReport('Split run', next.records);
    expect(md).toContain('## By split');
    expect(md).toContain('| holdout | 0.0%');
    expect(md).toContain('| dev | 100.0%');

    const html = htmlReport('Split run', next.records);
    expect(html).toContain('By split (holdout vs dev)');

    // Default `compare` uses holdout only → 0 fixed (dev win doesn't inflate holdout!).
    await main(['compare', base.jsonlPath, next.jsonlPath]);
    expect(stdout.join('\n')).toContain('(holdout split)');
    expect(stdout.join('\n')).toContain('0 fixed, 0 regressed');

    // `--split all` includes dev → 1 fixed.
    stdout = [];
    await main(['compare', base.jsonlPath, next.jsonlPath, '--split', 'all']);
    expect(stdout.join('\n')).toContain('1 fixed, 0 regressed');

    // `task suggest --since-last-run` runs cleanly against the recorded manifest timestamp.
    const cfgFile = path.join(fixture.repo.dir, 'hindsight.config.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        tasks: 'bench/tasks.json',
        results: '.bench-results',
        checks: config.checks,
      }),
    );
    saveTasks(config.tasksPath, [devTask]);
    stdout = [];
    await main(['task', 'suggest', '--config', cfgFile, '--since-last-run']);
    expect(process.exitCode).toBeUndefined();
  });
});
