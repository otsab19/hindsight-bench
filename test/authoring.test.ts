import { afterEach, describe, expect, it } from 'vitest';
import { lintTask } from '../src/tasks/lint.js';
import { TaskSchema } from '../src/tasks/schema.js';
import { suggestTasks } from '../src/tasks/suggest.js';
import { jsSlugRepo, makeRepo, testConfig } from './helpers.js';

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
