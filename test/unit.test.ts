import { describe, expect, it } from 'vitest';
import { presets } from '../src/config/presets.js';
import {
  dirsOf,
  effectiveMatrix,
  expandCommand,
  matrixCombinations,
} from '../src/grade/placeholders.js';
import { htmlReport } from '../src/report/html.js';
import { compare, summarize } from '../src/report/summary.js';
import type { TrialRecord } from '../src/results/store.js';
import { estimateCost, parseClaudeJson, parseCodexJsonl } from '../src/runners/usage.js';
import {
  bootstrapCostRatio,
  bootstrapMeanDiff,
  mcnemarExact,
  passAllK,
  passAtK,
  wilsonInterval,
} from '../src/stats/index.js';
import { fromLegacyTask, TaskSchema } from '../src/tasks/schema.js';
import { shellQuote } from '../src/util/exec.js';
import { globToRegExp, matchesAny } from '../src/util/glob.js';

describe('glob', () => {
  it.each([
    ['**/*.test.*', 'src/a/b.test.ts', true],
    ['**/*.test.*', 'b.test.ts', true],
    ['*.py', 'pkg/mod.py', true],
    ['docs/', 'docs/guide/intro.md', true],
    ['docs/', 'src/docs.ts', false],
    ['**/__tests__/**', 'src/__tests__/x.ts', true],
    ['src/*.ts', 'src/a/b.ts', false],
    ['**/*_test.go', 'pkg/x_test.go', true],
  ])('%s matches %s: %s', (pattern, file, expected) => {
    expect(globToRegExp(pattern).test(file)).toBe(expected);
  });

  it('matches any of several', () => {
    expect(matchesAny('a/b.md', ['*.ts', '*.md'])).toBe(true);
    expect(matchesAny('a/b.md', [])).toBe(false);
  });
});

describe('check commands', () => {
  const values = {
    taskId: 'fix-1',
    hiddenTests: ['test/a b.test.ts', "it's.test.ts"],
    regressionTests: [],
    changedFiles: ['pkg/x.go', 'pkg/y.go', 'main.go'],
  };

  it('fills paths, quoted for the shell', () => {
    expect(expandCommand('jest {hiddenTests}', values)).toEqual({
      command: `jest 'test/a b.test.ts' 'it'\\''s.test.ts'`,
    });
    expect(expandCommand('go test {changedDirs} # {taskId}', values).command).toBe(
      'go test ./pkg . # fix-1',
    );
  });

  it('skips a check whose paths are empty, and leaves unknown braces alone', () => {
    expect(expandCommand('jest {regressionTests}', values)).toEqual({
      command: null,
      skipped: 'no regressionTests',
    });
    expect(expandCommand('echo {notAPlaceholder} {hiddenTests}', values).command).toContain(
      '{notAPlaceholder}',
    );
  });

  it('expands a matrix, with the task overriding the check', () => {
    expect(matrixCombinations({ A: ['1', '2'], B: ['x'] })).toEqual([
      { A: '1', B: 'x' },
      { A: '2', B: 'x' },
    ]);
    expect(matrixCombinations(undefined)).toEqual([{}]);
    expect(effectiveMatrix({ DESIGN: ['a', 'b', 'c'] }, { DESIGN: ['b'], OTHER: ['z'] })).toEqual({
      DESIGN: ['b'],
    });
    expect(effectiveMatrix(undefined, { DESIGN: ['b'] })).toBeUndefined();
  });

  it('lists folders once, the way go test takes them', () => {
    expect(dirsOf(['a/b/c_test.go', 'a/b/d_test.go', 'x_test.go'])).toEqual(['./a/b', '.']);
  });

  it('quotes only what needs it', () => {
    expect(shellQuote('src/a.ts')).toBe('src/a.ts');
    expect(shellQuote('a b')).toBe("'a b'");
  });
});

describe('presets for JS/TS, Python and Go', () => {
  it('builds checks with the right placeholders and failure modes', () => {
    expect(presets.jest()).toMatchObject({
      run: 'npx jest --runInBand {hiddenTests}',
      failureMode: 'hidden_test_fail',
    });
    expect(presets.vitest({ tests: 'regression' })).toMatchObject({
      name: 'vitest-regression',
      run: 'npx vitest run {regressionTests}',
      failureMode: 'regression',
    });
    expect(presets.pytest({ python: '.venv/bin/python' }).run).toBe(
      '.venv/bin/python -m pytest -q {hiddenTests}',
    );
    expect(presets.goTest().run).toBe('go test {hiddenTestDirs}');
    expect(presets.goTest({ tests: 'regression' }).run).toBe('go test {regressionTestDirs}');
    expect(presets.eslint().changedFiles).toContain('*.tsx');
    expect(presets.ruff().changedFiles).toEqual(['*.py']);
  });
});

describe('tasks', () => {
  it('reads the prototype format (preFixSha, designs…)', () => {
    const task = TaskSchema.parse(
      fromLegacyTask({
        id: 'x',
        title: 'X',
        preFixSha: 'aaaa1111',
        fixSha: 'bbbb2222',
        hiddenTestFiles: ['a.test.ts'],
        regressionTestFiles: ['b.test.ts'],
        designs: ['design-1'],
        prompt: 'p',
      }),
    );
    expect(task).toMatchObject({
      preFix: 'aaaa1111',
      fix: 'bbbb2222',
      hiddenTests: ['a.test.ts'],
      regressionTests: ['b.test.ts'],
      matrix: { DESIGN: ['design-1'] },
      category: 'uncategorized',
      flaky: false,
    });
  });

  it('refuses a task without hidden tests or with a bad id', () => {
    const base = {
      id: 'ok',
      title: 't',
      preFix: 'aaaa',
      fix: 'bbbb',
      hiddenTests: ['t'],
      prompt: 'p',
    };
    expect(TaskSchema.safeParse(base).success).toBe(true);
    expect(TaskSchema.safeParse({ ...base, hiddenTests: [] }).success).toBe(false);
    expect(TaskSchema.safeParse({ ...base, id: 'has space' }).success).toBe(false);
  });
});

describe('statistics', () => {
  it('Wilson interval', () => {
    const { low, high } = wilsonInterval(8, 10);
    expect(low).toBeCloseTo(0.4902, 3);
    expect(high).toBeCloseTo(0.9433, 3);
    expect(wilsonInterval(0, 0)).toEqual({ low: 0, high: 1 });
  });

  it('exact McNemar', () => {
    expect(mcnemarExact(8, 1)).toBeCloseTo(0.0391, 3);
    expect(mcnemarExact(3, 3)).toBe(1);
    expect(mcnemarExact(0, 0)).toBe(1);
  });

  it('paired bootstrap interval: reproducible, and around the observed change', () => {
    const pairs = [
      ...Array.from({ length: 12 }, () => ({ base: 0, next: 1 })),
      ...Array.from({ length: 8 }, () => ({ base: 0, next: 0 })),
    ];
    const interval = bootstrapMeanDiff(pairs);
    expect(interval).toEqual(bootstrapMeanDiff(pairs));
    expect(interval?.low).toBeGreaterThan(0.3);
    expect(interval?.high).toBeLessThan(0.85);
    expect(interval?.low).toBeLessThan(0.6);
    expect(interval?.high).toBeGreaterThan(0.6);
    expect(bootstrapMeanDiff([{ base: 0, next: 1 }])).toBeNull();
  });

  it('bootstrap interval for the cost ratio: brackets it, and gives up when too little was solved', () => {
    // Every task solved in both runs; the new run costs 2× on each.
    const doubled = Array.from({ length: 10 }, (_, i) => ({
      baseCost: 1 + i,
      basePasses: 1,
      nextCost: 2 * (1 + i),
      nextPasses: 1,
    }));
    expect(bootstrapCostRatio(doubled)).toEqual({ low: 2, high: 2 });
    // Costs that vary by task: the interval holds the observed ratio, 1.5.
    const mixed = Array.from({ length: 12 }, (_, i) => ({
      baseCost: 1,
      basePasses: 1,
      nextCost: i % 2 === 0 ? 1 : 2,
      nextPasses: 1,
    }));
    const interval = bootstrapCostRatio(mixed);
    expect(interval?.low).toBeLessThan(1.5);
    expect(interval?.high).toBeGreaterThan(1.5);
    expect(interval?.low).toBeGreaterThan(1);
    // The baseline solved one task in ten: most resamples have nothing solved, so no interval.
    const rare = Array.from({ length: 10 }, (_, i) => ({
      baseCost: 1,
      basePasses: i === 0 ? 1 : 0,
      nextCost: 1,
      nextPasses: 1,
    }));
    expect(bootstrapCostRatio(rare)).toBeNull();
  });

  it('pass@k and pass^k', () => {
    expect(passAtK(3, 0, 1)).toBe(0);
    expect(passAtK(3, 3, 1)).toBe(1);
    expect(passAtK(3, 1, 1)).toBeCloseTo(1 / 3);
    expect(passAtK(3, 1, 2)).toBeCloseTo(2 / 3);

    expect(passAllK(3, 3, 3)).toBe(1);
    expect(passAllK(3, 2, 3)).toBe(0);
    expect(passAllK(3, 2, 2)).toBeCloseTo(1 / 3);
    expect(passAllK(4, 3, 2)).toBeCloseTo(0.5);
    expect(passAllK(3, 2, 1)).toBeCloseTo(2 / 3);
  });
});

describe('agent usage', () => {
  it('reads Claude Code JSON, also after a stray line', () => {
    const json = JSON.stringify({
      is_error: false,
      total_cost_usd: 0.12,
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 7,
      },
    });
    expect(parseClaudeJson(`warning\n${json}`).usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 100,
      cacheWriteTokens: 7,
      costUsd: 0.12,
    });
    expect(parseClaudeJson('not json').usage.costUsd).toBeNull();
  });

  it('estimates cost from tokens and a price per million tokens', () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheReadTokens: 2_000_000,
      cacheWriteTokens: null,
      costUsd: null,
    };
    expect(estimateCost(usage, { input: 3, output: 15, cacheRead: 0.3 })).toBeCloseTo(5.1);
    expect(
      estimateCost({ ...usage, inputTokens: null, outputTokens: null }, { input: 1, output: 1 }),
    ).toBeNull();
  });

  it('sums Codex JSON lines', () => {
    const lines = [
      JSON.stringify({
        type: 'turn',
        usage: { input_tokens: 3, output_tokens: 1, cached_input_tokens: 2 },
      }),
      'noise',
      JSON.stringify({ msg: { usage: { input_tokens: 4, output_tokens: 2 } } }),
    ].join('\n');
    // Codex counts cached tokens inside input_tokens: the uncached input is recorded.
    expect(parseCodexJsonl(lines)).toMatchObject({
      inputTokens: 5,
      outputTokens: 3,
      cacheReadTokens: 2,
    });
  });
});

function record(taskId: string, passed: boolean, extra: Partial<TrialRecord> = {}): TrialRecord {
  return {
    runId: 'r',
    taskId,
    title: taskId,
    category: 'c',
    variant: 'v',
    runner: 'claude-code',
    model: 'default',
    trial: 1,
    passed,
    failureMode: passed ? 'pass' : 'hidden_test_fail',
    summary: '',
    startedAt: '',
    durationMs: 1000,
    gradeDurationMs: 0,
    usage: {
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: 0.5,
    },
    changedFiles: [],
    diff: { added: 0, removed: 0 },
    tamperedTests: [],
    protectedChanged: [],
    scope: { goldFiles: 1, touchedGoldFiles: 1, extraFiles: 0 },
    checks: [],
    ...extra,
  };
}

describe('summaries and comparisons', () => {
  it('summarises pass rate, cost per solve, failure modes and pass@k', () => {
    const summary = summarize([
      record('a', true),
      record('a', false, { trial: 2 }),
      record('b', false),
      record('b', false, { trial: 2 }),
    ]);
    expect(summary.passRate).toBe(0.25);
    expect(summary.tasksSolved).toBe(1);
    expect(summary.byFailureMode).toEqual({ pass: 1, hidden_test_fail: 3 });
    expect(summary.costUsd).toBe(2);
    expect(summary.costPerSolvedTaskUsd).toBe(2);
    expect(summary.passAtK?.k).toBe(2);
    expect(summary.passAtK?.value).toBeCloseTo(0.5);
    expect(summary.passAllK?.k).toBe(2);
    expect(summary.passAllK?.value).toBe(0);

    const reliable = summarize([
      record('a', true),
      record('a', true, { trial: 2 }),
      record('b', true),
      record('b', false, { trial: 2 }),
    ]);
    expect(reliable.passAtK?.value).toBe(1);
    expect(reliable.passAllK?.value).toBe(0.5);
  });

  it('names flips and says when a difference is significant', () => {
    const ids = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9'];
    const base = ids.map((id) => record(id, id === 't9'));
    const better = ids.map((id) => record(id, id !== 't9'));
    const result = compare(base, better);
    expect(result.fixed).toHaveLength(8);
    expect(result.regressed).toEqual(['t9']);
    expect(result.significant).toBe(true);
    expect(result.verdict).toMatch(/^Better: \+78 pts pass rate/);

    const same = compare(base, base);
    expect(same.significant).toBe(false);
    expect(same.verdict).toMatch(/^No significant difference/);
  });

  it('measures the change on shared tasks only, and leans the way the tasks flipped', () => {
    const shared = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9'];
    // The baseline also ran 30 easy tasks, the new run 30 hard ones: neither belongs in the delta.
    const easy = Array.from({ length: 30 }, (_, i) => record(`easy${i}`, true));
    const hard = Array.from({ length: 30 }, (_, i) => record(`hard${i}`, false));
    const result = compare(
      [...shared.map((id) => record(id, false)), ...easy],
      [...shared.map((id) => record(id, true)), ...hard],
    );
    expect(result.shared).toBe(9);
    expect(result.passRateDelta).toBe(1);
    expect(result.direction).toBe('better');
    expect(result.verdict).toMatch(
      /^Better: \+100 pts pass rate \(95% CI \+100\.\.\+100\) on 9 shared tasks/,
    );
  });

  it('gives the cost change with an interval when both runs solved enough', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `t${i}`);
    const base = ids.map((id) => record(id, true));
    const pricier = ids.map((id, i) =>
      record(id, true, {
        usage: { ...record(id, true).usage, costUsd: i % 2 === 0 ? 0.5 : 1 },
      }),
    );
    const result = compare(base, pricier);
    expect(result.costPerSolvedRatio).toBeCloseTo(1.5);
    expect(result.costPerSolvedRatioInterval?.low).toBeLessThan(1.5);
    expect(result.costPerSolvedRatioInterval?.high).toBeGreaterThan(1.5);
    expect(result.verdict).toMatch(/1\.50× cost per solved task \(95% CI 1\.\d\d\.\.\d\.\d\d×\)/);
  });
});

describe('HTML report', () => {
  it('escapes everything that comes from a run', () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const html = htmlReport('Run <b>x</b>', [
      record('task-1', false, {
        summary: hostile,
        checks: [
          {
            name: 'tests',
            failureMode: 'hidden_test_fail',
            passed: false,
            durationMs: 1,
            timedOut: false,
            exitCode: 1,
            command: 'npx vitest',
            output: `</pre><script>alert(2)</script>`,
          },
        ],
      }),
    ]);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('<title>Run &lt;b&gt;x&lt;/b&gt;</title>');
    expect(html).toContain('Median agent time');
  });

  it('never writes NaN SVG coordinates when every variant costs $0', () => {
    const zero = {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: 0,
    };
    const html = htmlReport('Zero cost', [
      record('task-1', true, { variant: 'v1', usage: zero }),
      record('task-1', true, { variant: 'v2', usage: zero }),
    ]);
    expect(html).not.toContain('NaN');
  });

  it('renders category breakdown, variant table, failure filters, theme toggle, and escaped diffs', () => {
    const html = htmlReport(
      'Demo comparison',
      [
        record('t1', false, {
          variant: 'base',
          category: 'auth',
          diffPath: 'r/t1.base.1.diff',
          diff: { added: 2, removed: 1 },
        }),
        record('t2', true, { variant: 'base', category: 'dates' }),
        record('t1', true, { variant: 'strict', category: 'auth' }),
        record('t2', true, { variant: 'strict', category: 'dates' }),
      ],
      undefined,
      {
        diffs: {
          'r/t1.base.1.diff': '@@ -1,2 +1,3 @@\n-old\n+new <script>x</script>',
        },
      },
    );
    expect(html).toContain('Pass rate by category');
    expect(html).toContain('id="theme-toggle"');
    expect(html).toContain('id="failure-filters"');
    expect(html).toContain('data-jump="fail-t1-base-1"');
    expect(html).toContain('Agent diff (+2 −1)');
    expect(html).toContain('+new &lt;script&gt;x&lt;/script&gt;');
    expect(html).not.toContain('<script>x</script>');
  });
});
