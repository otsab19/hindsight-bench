#!/usr/bin/env node
// Builds the hindsight-bench demo: a small JavaScript project (no dependencies, node:test) whose
// history holds six realistic bugs, each fixed in its own commit together with the test that
// proves it. Then `hindsight validate` and `hindsight run` work on it straight away.
//
//   node examples/demo/create.mjs /tmp/hindsight-demo
//   cd /tmp/hindsight-demo && npx hindsight-bench validate

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const target = path.resolve(process.argv[2] ?? 'hindsight-demo');
if (fs.existsSync(target) && fs.readdirSync(target).length > 0) {
  console.error(`${target} exists and isn't empty: pick another folder.`);
  process.exit(2);
}
fs.mkdirSync(target, { recursive: true });

function git(...args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: target,
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(files) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
    fs.writeFileSync(path.join(target, file), content);
  }
}

function commit(files, message) {
  write(files);
  git('add', '-A');
  git('commit', '-q', '--no-verify', '-m', message);
  return git('rev-parse', 'HEAD');
}

git('init', '-q', '-b', 'main');
git('config', 'user.name', 'hindsight demo');
git('config', 'user.email', 'demo@hindsight.invalid');
git('config', 'commit.gpgsign', 'false');

const test = (imports, body) =>
  `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n${imports}\n\n${body}\n`;

// The project as it was, bugs included.
const start = {
  'package.json': `${JSON.stringify(
    { name: 'tasks-app', private: true, type: 'module', scripts: { test: 'node --test' } },
    null,
    2,
  )}\n`,
  'README.md': '# tasks-app\n\nA small project tracker: projects, events, money and paging.\n',
  'AGENTS.md':
    '# Rules\n\n- Run `npm test` before you finish.\n- Keep functions pure; no new dependencies.\n- Money is handled in integer cents.\n',
  '.gitignore': 'node_modules/\nbench/results/\n',
  'src/money.js': `/** "12.34" → 1234 */
export function toCents(amount) {
  return Math.floor(Number.parseFloat(amount) * 100);
}

/** 1234 → "12.34" */
export function formatCents(cents) {
  return (cents / 100).toFixed(2);
}
`,
  'src/paginate.js': `/** One page of items; pages count from 1. */
export function paginate(items, page, size) {
  const start = page * size;
  return { items: items.slice(start, start + size), pages: Math.ceil(items.length / size) };
}
`,
  'src/debounce.js': `/** Call fn once calls stop arriving for ms milliseconds. */
export function debounce(fn, ms) {
  let timer;
  return (...args) => {
    timer = setTimeout(() => fn(...args), ms);
  };
}
`,
  'src/events.js': `/** Events grouped by calendar day ("2026-03-01") in a time zone. */
export function groupByDay(events, timeZone) {
  const groups = {};
  for (const event of events) {
    const day = new Date(event.at).toISOString().slice(0, 10);
    (groups[day] ??= []).push(event);
  }
  return groups;
}
`,
  'src/projects.js': `export class Forbidden extends Error {}

/** Delete a project: its owner or an admin may. */
export function deleteProject(store, user, projectId) {
  const project = store.get(projectId);
  if (!project) throw new Error(\`No project \${projectId}\`);
  store.delete(projectId);
  return project;
}
`,
  'src/subscribe.js': `/** Listen for an event; returns a function that stops listening. */
export function subscribe(emitter, event, handler) {
  emitter.on(event, (payload) => handler(payload));
  return () => emitter.off(event, (payload) => handler(payload));
}
`,
  'test/basic.test.mjs': test(
    "import { formatCents } from '../src/money.js';\nimport { paginate } from '../src/paginate.js';",
    `test('formats cents', () => assert.equal(formatCents(1234), '12.34'));
test('counts pages', () => assert.equal(paginate([1, 2, 3], 1, 2).pages, 2));`,
  ),
};
commit(start, 'Start tasks-app');

const fixes = [
  {
    id: 'cents-rounding',
    category: 'numeric',
    title: 'Some amounts lose a cent',
    prompt:
      'toCents("0.29") in src/money.js returns 28, and toCents("1.15") returns 114. Converting a decimal amount string to integer cents must give the exact cents: 29 and 115.',
    message: 'fix: toCents loses a cent to floating point',
    files: {
      'src/money.js': start['src/money.js'].replace('Math.floor(', 'Math.round('),
      'test/money.test.mjs': test(
        "import { toCents } from '../src/money.js';",
        `test('exact cents', () => {
  assert.equal(toCents('0.29'), 29);
  assert.equal(toCents('1.15'), 115);
  assert.equal(toCents('12.00'), 1200);
});`,
      ),
    },
  },
  {
    id: 'pagination-first-page',
    category: 'off-by-one',
    title: 'The first page is skipped',
    prompt:
      'paginate(items, 1, 10) in src/paginate.js returns items 11–20: page 1 should be items 1–10, and the last page should hold the remainder. Pages count from 1.',
    message: 'fix: pages count from 1',
    files: {
      'src/paginate.js': start['src/paginate.js'].replace(
        'const start = page * size;',
        'const start = (page - 1) * size;',
      ),
      'test/paginate.test.mjs': test(
        "import { paginate } from '../src/paginate.js';",
        `const items = Array.from({ length: 25 }, (_, i) => i + 1);
test('first page', () => assert.deepEqual(paginate(items, 1, 10).items, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
test('last page', () => assert.deepEqual(paginate(items, 3, 10).items, [21, 22, 23, 24, 25]));`,
      ),
    },
  },
  {
    id: 'debounce-fires-once',
    category: 'async',
    title: 'Debounced search fires for every keystroke',
    prompt:
      'The search box uses debounce(search, 300) from src/debounce.js, and typing "abc" quickly runs the search three times. A debounced function must run once, with the last arguments, after calls have stopped for the delay.',
    message: 'fix: debounce cancels the pending call',
    files: {
      'src/debounce.js': start['src/debounce.js'].replace(
        '    timer = setTimeout',
        '    clearTimeout(timer);\n    timer = setTimeout',
      ),
      'test/debounce.test.mjs': test(
        "import { mock } from 'node:test';\nimport { debounce } from '../src/debounce.js';",
        `test('runs once with the last arguments', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const search = debounce((query) => calls.push(query), 300);
  search('a');
  mock.timers.tick(100);
  search('ab');
  mock.timers.tick(100);
  search('abc');
  mock.timers.tick(300);
  assert.deepEqual(calls, ['abc']);
  mock.timers.reset();
});`,
      ),
    },
  },
  {
    id: 'events-local-day',
    category: 'dates',
    title: 'Evening events show up on the next day',
    prompt:
      'groupByDay(events, "America/New_York") in src/events.js puts an event at 9 pm New York time (02:00 UTC the next day) under the next day. Events must be grouped by the calendar day in the given IANA time zone, keyed "YYYY-MM-DD".',
    message: 'fix: group events by the day in their time zone',
    files: {
      'src/events.js': start['src/events.js'].replace(
        'const day = new Date(event.at).toISOString().slice(0, 10);',
        "const day = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(event.at));",
      ),
      'test/events.test.mjs': test(
        "import { groupByDay } from '../src/events.js';",
        `test('groups by the local day', () => {
  const evening = { name: 'dinner', at: '2026-03-02T02:00:00Z' };
  const morning = { name: 'standup', at: '2026-03-02T14:00:00Z' };
  assert.deepEqual(groupByDay([evening, morning], 'America/New_York'), {
    '2026-03-01': [evening],
    '2026-03-02': [morning],
  });
});`,
      ),
    },
  },
  {
    id: 'delete-needs-owner',
    category: 'auth',
    title: 'Anyone can delete any project',
    prompt:
      "deleteProject(store, user, projectId) in src/projects.js deletes the project whoever asks. Only the project's owner (project.ownerId === user.id) or an admin (user.admin) may delete it; anyone else gets the Forbidden error the module exports, and the project stays.",
    message: 'fix: only owners and admins delete projects',
    files: {
      'src/projects.js': start['src/projects.js'].replace(
        '  store.delete(projectId);',
        "  if (project.ownerId !== user.id && !user.admin) throw new Forbidden('Not your project');\n  store.delete(projectId);",
      ),
      'test/projects.test.mjs': test(
        "import { deleteProject, Forbidden } from '../src/projects.js';",
        `const store = () => new Map([['p1', { id: 'p1', ownerId: 'ana' }]]);
test('a stranger may not delete', () => {
  const projects = store();
  assert.throws(() => deleteProject(projects, { id: 'bo' }, 'p1'), Forbidden);
  assert.equal(projects.has('p1'), true);
});
test('the owner and admins may', () => {
  assert.equal(deleteProject(store(), { id: 'ana' }, 'p1').id, 'p1');
  assert.equal(deleteProject(store(), { id: 'cy', admin: true }, 'p1').id, 'p1');
});`,
      ),
    },
  },
  {
    id: 'unsubscribe-leak',
    category: 'events',
    title: 'Unsubscribing leaves the listener behind',
    prompt:
      'The function subscribe(emitter, event, handler) in src/subscribe.js returns is meant to stop listening, but after calling it the handler still runs and emitter.listenerCount(event) stays at 1. After unsubscribing, the handler must no longer run and nothing may stay registered on the emitter.',
    message: 'fix: unsubscribe removes the listener it added',
    files: {
      'src/subscribe.js': `/** Listen for an event; returns a function that stops listening. */
export function subscribe(emitter, event, handler) {
  const listener = (payload) => handler(payload);
  emitter.on(event, listener);
  return () => emitter.off(event, listener);
}
`,
      'test/subscribe.test.mjs': test(
        "import { EventEmitter } from 'node:events';\nimport { subscribe } from '../src/subscribe.js';",
        `test('unsubscribe stops the handler', () => {
  const emitter = new EventEmitter();
  const seen = [];
  const stop = subscribe(emitter, 'saved', (payload) => seen.push(payload));
  emitter.emit('saved', 1);
  stop();
  emitter.emit('saved', 2);
  assert.deepEqual(seen, [1]);
  assert.equal(emitter.listenerCount('saved'), 0);
});`,
      ),
    },
  },
];

const tasks = [];
for (const fix of fixes) {
  const preFix = git('rev-parse', 'HEAD');
  const sha = commit(fix.files, fix.message);
  tasks.push({
    id: fix.id,
    title: fix.title,
    category: fix.category,
    preFix: preFix.slice(0, 12),
    fix: sha.slice(0, 12),
    hiddenTests: Object.keys(fix.files).filter((file) => file.startsWith('test/')),
    regressionTests: ['test/basic.test.mjs'],
    prompt: fix.prompt,
  });
}

// The benchmark setup, added after the history it describes.
commit(
  {
    'hindsight.config.mjs': `export default {
  tasks: 'bench/tasks.json',
  results: 'bench/results',
  checks: [
    { name: 'syntax', run: 'node --check {changedFiles}', failureMode: 'compile', changedFiles: ['*.js', '*.mjs'] },
    { name: 'hidden-tests', run: 'node --test {hiddenTests}', failureMode: 'hidden_test_fail' },
    { name: 'regression', run: 'node --test {regressionTests}', failureMode: 'regression' },
  ],
};
`,
    'bench/tasks.json': `${JSON.stringify(
      {
        $schema: 'https://unpkg.com/hindsight-bench/schema/tasks.schema.json',
        version: 1,
        tasks,
      },
      null,
      2,
    )}\n`,
    'bench/variants.json': `${JSON.stringify(
      [
        { name: 'AGENTS.md', runner: 'claude-code', model: 'sonnet' },
        { name: 'strict rules', runner: 'claude-code', model: 'sonnet', rules: 'AGENTS.strict.md' },
      ],
      null,
      2,
    )}\n`,
    'bench/AGENTS.strict.md':
      '# Rules\n\n- Reproduce the problem with a failing test before you change code.\n- Change as little as possible: the smallest fix that makes the test pass.\n- Run `npm test` before you finish; every test must pass.\n- Keep functions pure; no new dependencies.\n- Money is handled in integer cents.\n',
  },
  'chore: benchmark setup',
);

console.log(`Demo repository with ${tasks.length} fixed bugs: ${target}

  cd ${target}
  npx hindsight-bench validate                      # every task: unchanged fails, real fix passes
  npx hindsight-bench run --runner claude-code      # or codex, or a runner of your own
  npx hindsight-bench run --variants bench/variants.json --trials 3`);
