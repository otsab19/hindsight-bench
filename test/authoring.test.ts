import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { draftingPrompt, draftPrompt } from '../src/tasks/draft.js';
import { lintTask } from '../src/tasks/lint.js';
import { loadTasks } from '../src/tasks/load.js';
import { TaskSchema } from '../src/tasks/schema.js';
import { suggestTasks } from '../src/tasks/suggest.js';
import { agentScript, jsSlugRepo, makeRepo, testConfig } from './helpers.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const CHECKS = [{ name: 't', run: 'node --test {hiddenTests}', failureMode: 'hidden_test_fail' }];

function slugTask(prompt: string) {
  const fixture = jsSlugRepo();
  cleanups.push(fixture.repo.cleanup);
  const config = testConfig(fixture.repo.dir, { checks: CHECKS, gold: { ignore: ['docs/'] } });
  return { config, task: TaskSchema.parse({ ...fixture.task, prompt }) };
}

describe('lintTask', () => {
  it('has nothing to say about a prompt that describes the problem', () => {
    const { config, task } = slugTask(
      'slug("Hello World") returns "Hello-World"; it must be lower case.',
    );
    expect(lintTask(config, task)).toEqual([]);
  });

  it('flags a prompt that names what only the fix adds', () => {
    const { config, task } = slugTask('Call toLowerCase in slug.');
    expect(lintTask(config, task)).toEqual([
      expect.objectContaining({
        kind: 'spoiler',
        message: expect.stringContaining('`toLowerCase`'),
      }),
    ]);
  });

  it('flags the placeholder prompt from task add', () => {
    const { config, task } = slugTask('TODO: describe the problem');
    expect(lintTask(config, task).map((warning) => warning.kind)).toEqual(['placeholder-prompt']);
  });

  it('flags hidden tests that use a function and a file only the fix adds, unless named', () => {
    const repo = makeRepo();
    cleanups.push(repo.cleanup);
    const preFix = repo.commit({ 'src/price.js': 'export const price = (n) => n;\n' }, 'start');
    const fix = repo.commit(
      {
        'src/money.js': 'export const formatCents = (n) => (n / 100).toFixed(2);\n',
        'test/money.test.mjs':
          "import { formatCents } from '../src/money.js';\nformatCents(129);\n",
      },
      'fix: show cents',
    );
    const config = testConfig(repo.dir, { checks: CHECKS });
    const base = {
      id: 'cents',
      title: 'Cents',
      preFix,
      fix,
      hiddenTests: ['test/money.test.mjs'],
    };
    const vague = lintTask(config, TaskSchema.parse({ ...base, prompt: 'Prices show no cents.' }));
    expect(vague).toEqual([
      expect.objectContaining({
        kind: 'missing-contract',
        message: expect.stringMatching(/`formatCents`, `src\/money\.js`/),
      }),
    ]);
    const named = lintTask(
      config,
      TaskSchema.parse({
        ...base,
        prompt: 'Add formatCents(cents) in src/money.js: 129 becomes "1.29".',
      }),
    );
    expect(named).toEqual([]);
  });
});

describe('draftPrompt', () => {
  /** The slug repo with a fake drafting agent that writes `draft` and records what it saw. */
  function drafting(draft: string | null) {
    const fixture = jsSlugRepo();
    cleanups.push(fixture.repo.cleanup);
    const { dir } = fixture.repo;
    const seen = path.join(dir, '..', `${path.basename(dir)}-seen.json`);
    cleanups.push(() => fs.rmSync(seen, { force: true }));
    const agent = agentScript(
      dir,
      'drafter',
      `import fs from 'node:fs';
const prompt = fs.readFileSync(process.argv[2], 'utf8');
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ prompt, files: fs.readdirSync('.') }));
const draft = ${JSON.stringify(draft)};
if (draft !== null) fs.writeFileSync('TASK_PROMPT.md', draft);`,
    );
    const config = testConfig(dir, {
      checks: CHECKS,
      gold: { ignore: ['docs/'] },
      runners: { drafter: { command: `${agent} {promptFile}` } },
    });
    const task = TaskSchema.parse({ ...fixture.task, prompt: 'TODO' });
    const saw = () =>
      JSON.parse(fs.readFileSync(seen, 'utf8')) as { prompt: string; files: string[] };
    return { config, task, saw, fixture };
  }

  it('drafts in an empty folder from the commit message and the tests, never the fix', async () => {
    const { config, task, saw } = drafting(
      '```\nslug("Hello World") returns "Hello-World"; links need "hello-world".\n```\n',
    );
    const result = await draftPrompt(config, task, { runner: 'drafter' });
    expect(result.prompt).toBe(
      'slug("Hello World") returns "Hello-World"; links need "hello-world".',
    );
    expect(result.warnings).toEqual([]);
    const { prompt, files } = saw();
    expect(files).toEqual(['.git']);
    expect(prompt).toContain('fix: slugs are lower case');
    expect(prompt).toContain('<file path="test/slug.test.mjs">');
    expect(prompt).toContain("assert.equal(slug('Hello World'), 'hello-world')");
    expect(prompt).toContain('Everything the tests use already exists before the fix.');
    // The fix's code and files are what the drafter must not see.
    expect(prompt).not.toContain('toLowerCase');
    expect(prompt).not.toContain('docs/changelog.md');
  });

  it('checks the draft for spoilers, and says when the agent wrote nothing', async () => {
    const spoiler = drafting('Call toLowerCase in slug.');
    const result = await draftPrompt(spoiler.config, spoiler.task, { runner: 'drafter' });
    expect(result.warnings.map((warning) => warning.kind)).toEqual(['spoiler']);

    const silent = drafting(null);
    await expect(draftPrompt(silent.config, silent.task, { runner: 'drafter' })).rejects.toThrow(
      /wrote no TASK_PROMPT\.md/,
    );
    await expect(draftPrompt(silent.config, silent.task, { runner: 'nobody' })).rejects.toThrow(
      /Unknown runner "nobody"/,
    );
  });

  it('asks the drafter to name the contract the tests need', () => {
    const repo = makeRepo();
    cleanups.push(repo.cleanup);
    const preFix = repo.commit({ 'src/price.js': 'export const price = (n) => n;\n' }, 'start');
    const fix = repo.commit(
      {
        'src/money.js': 'export const formatCents = (n) => (n / 100).toFixed(2);\n',
        'test/money.test.mjs':
          "import { formatCents } from '../src/money.js';\nformatCents(129);\n",
      },
      'fix: show cents',
    );
    const config = testConfig(repo.dir, { checks: CHECKS });
    const task = TaskSchema.parse({
      id: 'cents',
      title: 'Cents',
      preFix,
      fix,
      hiddenTests: ['test/money.test.mjs'],
      prompt: 'TODO',
    });
    expect(draftingPrompt(config, task)).toContain(
      "The tests use names that don't exist before the fix: `formatCents`, `src/money.js`.",
    );
  });

  it('task add --draft-prompt saves the drafted prompt for review', async () => {
    const { config, fixture } = drafting('slug("Hello World") keeps capitals; it must not.');
    const configPath = path.join(fixture.repo.dir, 'hindsight.config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        tasks: 'bench/tasks.json',
        checks: CHECKS,
        runners: { drafter: { command: config.runners.drafter?.command } },
      }),
    );
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => output.push(args.join(' ')));
    cleanups.push(() => vi.restoreAllMocks());
    await main([
      'task',
      'add',
      fixture.fix,
      '--config',
      configPath,
      '--draft-prompt',
      '--runner',
      'drafter',
    ]);
    const [saved] = loadTasks(path.join(fixture.repo.dir, 'bench/tasks.json'));
    expect(saved?.prompt).toBe('slug("Hello World") keeps capitals; it must not.');
    expect(output.join('\n')).toMatch(/review.*the drafted prompt/);
  });
});

describe('suggestTasks', () => {
  function history() {
    const repo = makeRepo();
    cleanups.push(repo.cleanup);
    repo.commit({ 'src/a.js': 'export const a = 1;\n', 'README.md': 'x\n' }, 'start');
    repo.commit({ 'README.md': 'y\n' }, 'docs: fix the readme');
    const big = repo.commit(
      {
        'src/a.js': 'export const a = 2;\n',
        'src/b.js': 'export const b = 2;\n',
        'test/a.test.js': 'a\n',
      },
      'Fix two things (#12)',
    );
    const small = repo.commit(
      { 'src/a.js': 'export const a = 3;\n', 'test/a.test.js': 'b\n' },
      'fix: a is three',
    );
    const feature = repo.commit(
      { 'src/c.js': 'export const c = 1;\n', 'test/c.test.js': 'c\n' },
      'feat: add c',
    );
    repo.commit({ 'test/a.test.js': 'c\n' }, 'fix: flaky test');
    return { repo, big, small, feature, config: testConfig(repo.dir, { checks: CHECKS }) };
  }

  it('lists fix commits that change tests and code, smallest first', () => {
    const { config, big, small } = history();
    const suggestions = suggestTasks(config);
    expect(suggestions.map((suggestion) => suggestion.fix)).toEqual([small, big]);
    expect(suggestions[0]).toMatchObject({
      subject: 'fix: a is three',
      tests: ['test/a.test.js'],
      sourceFiles: ['src/a.js'],
      sourceLines: 2,
    });
  });

  it('can include any message, and leaves out commits tasks already use', () => {
    const { config, big, small, feature } = history();
    const all = suggestTasks(config, { anyMessage: true, exclude: [small.slice(0, 12)] });
    expect(all.map((suggestion) => suggestion.fix)).toEqual([feature, big]);
  });
});
