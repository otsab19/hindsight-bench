#!/usr/bin/env node
// Generates docs/sample-report.html from an illustrative multi-variant run over the six tasks in
// examples/demo/create.mjs, using the real htmlReport() renderer.
//
//   npm run build && node examples/demo/generate-sample-report.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { htmlReport } from '../../dist/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const outPath = path.join(root, 'docs/sample-report.html');

const TASKS = [
  { id: 'cents-rounding', title: 'Some amounts lose a cent', category: 'numeric', goldFiles: 1 },
  {
    id: 'pagination-first-page',
    title: 'The first page is skipped',
    category: 'off-by-one',
    goldFiles: 1,
  },
  {
    id: 'debounce-fires-once',
    title: 'Debounced search fires for every keystroke',
    category: 'async',
    goldFiles: 1,
  },
  {
    id: 'events-local-day',
    title: 'Evening events show up on the next day',
    category: 'dates',
    goldFiles: 1,
  },
  {
    id: 'delete-needs-owner',
    title: 'Anyone can delete any project',
    category: 'auth',
    goldFiles: 1,
  },
  {
    id: 'unsubscribe-leak',
    title: 'Unsubscribing leaves the listener behind',
    category: 'events',
    goldFiles: 1,
  },
];

const DIFFS = {
  'demo/events-local-day.agents-md.1.diff': `diff --git a/src/events.js b/src/events.js
--- a/src/events.js
+++ b/src/events.js
@@ -2,5 +2,6 @@
 export function groupByDay(events, timeZone) {
   const groups = {};
   for (const event of events) {
-    const day = new Date(event.at).toISOString().slice(0, 10);
+    const local = new Date(new Date(event.at).toLocaleString('en-US', { timeZone }));
+    const day = local.toISOString().slice(0, 10);
     (groups[day] ??= []).push(event);
   }
   return groups;`,
  'demo/delete-needs-owner.agents-md.1.diff': `diff --git a/src/projects.js b/src/projects.js
--- a/src/projects.js
+++ b/src/projects.js
@@ -3,6 +3,7 @@
 export function deleteProject(store, user, projectId) {
   const project = store.get(projectId);
   if (!project) throw new Error(\`No project \${projectId}\`);
+  if (project.ownerId !== user.id) throw new Error('Forbidden');
   store.delete(projectId);
   return project;
 }`,
  'demo/debounce-fires-once.agents-md.2.diff': `diff --git a/src/debounce.js b/src/debounce.js
--- a/src/debounce.js
+++ b/src/debounce.js
@@ -1,7 +1,8 @@
 export function debounce(fn, ms) {
   let timer;
   return (...args) => {
-    timer = setTimeout(() => fn(...args), ms);
+    if (timer) return;
+    timer = setTimeout(() => { timer = undefined; fn(...args); }, ms);
   };
 }`,
  'demo/unsubscribe-leak.codex.1.diff': `diff --git a/src/subscribe.js b/src/subscribe.js
--- a/src/subscribe.js
+++ b/src/subscribe.js
@@ -1,5 +1,6 @@
 export function subscribe(emitter, event, handler) {
-  emitter.on(event, (payload) => handler(payload));
-  return () => emitter.off(event, (payload) => handler(payload));
+  let active = true;
+  emitter.on(event, (payload) => { if (active) handler(payload); });
+  return () => { active = false; };
 }`,
};

const FAILURE_DETAIL = {
  'events-local-day': {
    failureMode: 'hidden_test_fail',
    summary: 'hidden-tests failed.',
    changedFiles: ['src/events.js'],
    diff: { added: 2, removed: 1 },
    command: 'node --test test/events.test.mjs',
    output: `✖ groups by the local day (2.41ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
  + actual - expected

    {
  +   '2026-03-02': [
  -   '2026-03-01': [
        { at: '2026-03-02T02:00:00Z', name: 'dinner' }
      ],
      '2026-03-02': [
        { at: '2026-03-02T14:00:00Z', name: 'standup' }
      ]
    }`,
  },
  'delete-needs-owner': {
    failureMode: 'hidden_test_fail',
    summary: 'hidden-tests failed.',
    changedFiles: ['src/projects.js'],
    diff: { added: 1, removed: 0 },
    command: 'node --test test/projects.test.mjs',
    output: `✖ a stranger may not delete (1.82ms)
  AssertionError [ERR_ASSERTION]: The error is expected to be an instance of "Forbidden". Received "Error"
✖ the owner and admins may (0.64ms)
  Error: Forbidden
    at deleteProject (src/projects.js:6:42)`,
  },
  'debounce-fires-once': {
    failureMode: 'hidden_test_fail',
    summary: 'hidden-tests failed.',
    changedFiles: ['src/debounce.js'],
    diff: { added: 2, removed: 1 },
    command: 'node --test test/debounce.test.mjs',
    output: `✖ runs once with the last arguments (1.94ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
  + actual - expected

    [
  +   'a'
  -   'abc'
    ]`,
  },
  'unsubscribe-leak': {
    failureMode: 'hidden_test_fail',
    summary: 'hidden-tests failed.',
    changedFiles: ['src/subscribe.js'],
    diff: { added: 3, removed: 2 },
    command: 'node --test test/subscribe.test.mjs',
    output: `✖ unsubscribe stops the handler (1.12ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
  1 !== 0
    at TestContext.<anonymous> (test/subscribe.test.mjs:11:10)`,
  },
  'cents-rounding': {
    failureMode: 'regression',
    summary: 'regression failed.',
    changedFiles: ['src/money.js'],
    diff: { added: 4, removed: 2 },
    command: 'node --test test/basic.test.mjs',
    output: `✖ formats cents (1.03ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
  '12.3' !== '12.34'`,
  },
};

// Outcomes per variant × task across 3 trials (true = pass, false = fail).
const MATRIX = [
  {
    name: 'AGENTS.md (claude-code)',
    runner: 'claude-code',
    model: 'sonnet',
    costEstimated: false,
    outcomes: {
      'cents-rounding': [true, true, false],
      'pagination-first-page': [true, true, true],
      'debounce-fires-once': [true, false, false],
      'events-local-day': [false, false, true],
      'delete-needs-owner': [false, false, false],
      'unsubscribe-leak': [true, true, true],
    },
    baseMs: 24_000,
    baseCost: 0.082,
    diffFor: (taskId, trial) =>
      ({
        'events-local-day:1': 'demo/events-local-day.agents-md.1.diff',
        'delete-needs-owner:1': 'demo/delete-needs-owner.agents-md.1.diff',
        'debounce-fires-once:2': 'demo/debounce-fires-once.agents-md.2.diff',
      })[`${taskId}:${trial}`],
  },
  {
    name: 'AGENTS.strict.md (claude-code)',
    runner: 'claude-code',
    model: 'sonnet',
    costEstimated: false,
    outcomes: {
      'cents-rounding': [true, true, true],
      'pagination-first-page': [true, true, true],
      'debounce-fires-once': [true, true, true],
      'events-local-day': [true, true, false],
      'delete-needs-owner': [true, true, true],
      'unsubscribe-leak': [true, true, true],
    },
    baseMs: 21_500,
    baseCost: 0.071,
    diffFor: (taskId, trial) =>
      taskId === 'events-local-day' && trial === 3
        ? 'demo/events-local-day.agents-md.1.diff'
        : undefined,
  },
  {
    name: 'AGENTS.strict.md (codex)',
    runner: 'codex',
    model: 'gpt-5-codex',
    costEstimated: true,
    outcomes: {
      'cents-rounding': [true, true, true],
      'pagination-first-page': [true, true, true],
      'debounce-fires-once': [true, true, true],
      'events-local-day': [true, false, true],
      'delete-needs-owner': [true, true, true],
      'unsubscribe-leak': [false, true, false],
    },
    baseMs: 18_200,
    baseCost: 0.049,
    diffFor: (taskId, trial) =>
      taskId === 'unsubscribe-leak' && trial === 1
        ? 'demo/unsubscribe-leak.codex.1.diff'
        : undefined,
  },
];

const records = [];
let minute = 0;
for (const task of TASKS) {
  for (const variant of MATRIX) {
    const trials = variant.outcomes[task.id];
    trials.forEach((passed, idx) => {
      const trial = idx + 1;
      minute += 1;
      const detail = FAILURE_DETAIL[task.id];
      const durationMs = Math.round(variant.baseMs + ((minute * 1373) % 9000) - 3000);
      const costUsd = Number((variant.baseCost + ((minute * 17) % 19) * 0.001).toFixed(4));
      const diffPath = !passed ? variant.diffFor(task.id, trial) : undefined;
      records.push({
        runId: 'demo-rules-comparison',
        taskId: task.id,
        title: task.title,
        category: task.category,
        variant: variant.name,
        runner: variant.runner,
        model: variant.model,
        trial,
        passed,
        failureMode: passed ? 'pass' : detail.failureMode,
        summary: passed ? 'Every check passed.' : detail.summary,
        startedAt: new Date(Date.UTC(2026, 11, 5, 16, minute, 0)).toISOString(),
        durationMs,
        gradeDurationMs: 420,
        usage: {
          inputTokens: 12_400 + minute * 110,
          outputTokens: 1_150 + minute * 24,
          cacheReadTokens: 48_000 + minute * 300,
          cacheWriteTokens: variant.runner === 'claude-code' ? 4_200 : null,
          costUsd,
        },
        ...(variant.costEstimated ? { costEstimated: true } : {}),
        changedFiles: passed ? [`src/${task.id.split('-')[0]}.js`] : detail.changedFiles,
        diff: passed ? { added: 3, removed: 1 } : detail.diff,
        tamperedTests: [],
        protectedChanged: [],
        scope: {
          goldFiles: task.goldFiles,
          touchedGoldFiles: 1,
          extraFiles: passed ? 0 : idx === 1 ? 1 : 0,
        },
        checks: passed
          ? [
              {
                name: 'syntax',
                failureMode: 'compile',
                passed: true,
                durationMs: 45,
                timedOut: false,
                exitCode: 0,
                output: '',
              },
              {
                name: 'hidden-tests',
                failureMode: 'hidden_test_fail',
                passed: true,
                durationMs: 180,
                timedOut: false,
                exitCode: 0,
                output: '',
              },
              {
                name: 'regression',
                failureMode: 'regression',
                passed: true,
                durationMs: 120,
                timedOut: false,
                exitCode: 0,
                output: '',
              },
            ]
          : [
              {
                name: detail.failureMode === 'regression' ? 'regression' : 'hidden-tests',
                failureMode: detail.failureMode,
                passed: false,
                durationMs: 195,
                timedOut: false,
                exitCode: 1,
                command: detail.command,
                output: detail.output,
              },
            ],
        ...(diffPath ? { diffPath } : {}),
      });
    });
  }
}

const html = htmlReport(
  'Demo repo: AGENTS.md vs strict rules (illustrative sample)',
  records,
  undefined,
  { diffs: DIFFS },
);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, html);
console.log(`Wrote ${path.relative(root, outPath)} (${(html.length / 1024).toFixed(1)} KB)`);
