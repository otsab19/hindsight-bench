import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { presets } from '../src/config/presets.js';
import { runBench } from '../src/run.js';
import { TaskSchema } from '../src/tasks/schema.js';
import { validateTasks } from '../src/validate.js';
import { agentScript, makeRepo, testConfig } from './helpers.js';

/** Python with pytest: HINDSIGHT_TEST_PYTHON, else python3 when it has pytest. */
const python = process.env.HINDSIGHT_TEST_PYTHON ?? 'python3';
const hasPytest = spawnSync(python, ['-m', 'pytest', '--version']).status === 0;
const hasGo = spawnSync('go', ['version']).status === 0;

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe.skipIf(!hasPytest)('Python (pytest)', () => {
  it('validates and grades a fix', async () => {
    const repo = makeRepo();
    cleanups.push(repo.cleanup);
    const preFix = repo.commit(
      {
        'pyproject.toml': '[project]\nname = "shop"\nversion = "0"\n',
        'shop/__init__.py': '',
        'shop/money.py': 'def cents(amount: str) -> int:\n    return int(float(amount) * 100)\n',
        'tests/__init__.py': '',
      },
      'start',
    );
    const fix = repo.commit(
      {
        'shop/money.py':
          'from decimal import Decimal\n\n\ndef cents(amount: str) -> int:\n    return int(Decimal(amount) * 100)\n',
        'tests/test_money.py':
          'from shop.money import cents\n\n\ndef test_no_float_rounding():\n    assert cents("0.29") == 29\n',
      },
      'fix: 0.29 becomes 28 cents',
    );
    const config = testConfig(repo.dir, {
      checks: [presets.pythonCompile({ python }), presets.pytest({ python })],
      runners: {
        fixer: {
          command: agentScript(
            repo.dir,
            'py-fixer',
            `import fs from 'node:fs';
fs.writeFileSync('shop/money.py', 'from decimal import Decimal\\n\\n\\ndef cents(amount: str) -> int:\\n    return int(Decimal(amount) * 100)\\n');`,
          ),
        },
      },
    });
    cleanups.push(() => fs.rmSync(config.resultsDir, { recursive: true, force: true }));
    const task = TaskSchema.parse({
      id: 'cents-rounding',
      title: 'Prices lose a cent',
      preFix,
      fix,
      hiddenTests: ['tests/test_money.py'],
      prompt: 'cents("0.29") returns 28; it must return 29.',
    });

    const [validation] = await validateTasks({ config, tasks: [task] });
    expect(validation?.verdict).toBe('ok');
    expect(validation?.noop.failureMode).toBe('hidden_test_fail');

    const [record] = (await runBench({ config, tasks: [task], variants: [{ runner: 'fixer' }] }))
      .records;
    expect(record).toMatchObject({ passed: true, changedFiles: ['shop/money.py'] });
  });
});

describe.skipIf(!hasGo)('Go (go test)', () => {
  it('validates and grades a fix, testing the right package', async () => {
    const repo = makeRepo();
    cleanups.push(repo.cleanup);
    const preFix = repo.commit(
      {
        'go.mod': 'module example.com/paging\n\ngo 1.21\n',
        'paging/pages.go':
          'package paging\n\n// Pages is how many pages hold total items, size per page.\nfunc Pages(total, size int) int {\n\treturn total / size\n}\n',
      },
      'start',
    );
    const fix = repo.commit(
      {
        'paging/pages.go':
          'package paging\n\n// Pages is how many pages hold total items, size per page.\nfunc Pages(total, size int) int {\n\treturn (total + size - 1) / size\n}\n',
        'paging/pages_test.go':
          'package paging\n\nimport "testing"\n\nfunc TestPartialLastPage(t *testing.T) {\n\tif got := Pages(11, 10); got != 2 {\n\t\tt.Fatalf("Pages(11, 10) = %d, want 2", got)\n\t}\n}\n',
      },
      'fix: the last partial page was dropped',
    );
    const config = testConfig(repo.dir, {
      checks: [presets.goBuild(), presets.goVet(), presets.goTest()],
      runners: {
        // Builds but is wrong: the hidden test must catch it.
        wrong: {
          command: agentScript(
            repo.dir,
            'go-wrong',
            `import fs from 'node:fs';
fs.writeFileSync('paging/pages.go', 'package paging\\n\\nfunc Pages(total, size int) int {\\n\\treturn total/size + 0\\n}\\n');`,
          ),
        },
        // Doesn't compile.
        broken: {
          command: agentScript(
            repo.dir,
            'go-broken',
            `import fs from 'node:fs'; fs.writeFileSync('paging/pages.go', 'package paging\\n\\nfunc Pages(');`,
          ),
        },
      },
    });
    cleanups.push(() => fs.rmSync(config.resultsDir, { recursive: true, force: true }));
    const task = TaskSchema.parse({
      id: 'partial-page',
      title: 'The last page is missing',
      preFix,
      fix,
      hiddenTests: ['paging/pages_test.go'],
      prompt: 'Pages(11, 10) returns 1; 11 items need 2 pages of 10.',
    });

    const [validation] = await validateTasks({ config, tasks: [task] });
    expect(validation?.verdict).toBe('ok');

    const records = (
      await runBench({
        config,
        tasks: [task],
        variants: [{ runner: 'wrong' }, { runner: 'broken' }],
      })
    ).records;
    expect(records.map((record) => record.failureMode)).toEqual(['hidden_test_fail', 'compile']);
    expect(records[0]?.checks.at(-1)?.command).toBe('go test ./paging');
  });
});
