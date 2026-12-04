import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/main.js';
import { readRecords } from '../src/results/store.js';
import { runBench } from '../src/run.js';
import { TaskSchema } from '../src/tasks/schema.js';
import { agentScript, jsSlugRepo, testConfig } from './helpers.js';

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

const FIX = `import fs from 'node:fs';
fs.writeFileSync('src/slug.js', "export const slug = (text) => text.trim().toLowerCase().replace(/\\\\s+/g, '-');\\n");
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2000000, output_tokens: 100000 } }));`;

function project() {
  const fixture = jsSlugRepo();
  cleanups.push(fixture.repo.cleanup);
  const { dir } = fixture.repo;
  fs.mkdirSync(path.join(dir, 'bench'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bench/tasks.json'), JSON.stringify({ tasks: [fixture.task] }));
  const configPath = path.join(dir, 'hindsight.config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      checks: [
        { name: 'hidden-tests', run: 'node --test {hiddenTests}', failureMode: 'hidden_test_fail' },
      ],
      gold: { ignore: ['docs/'] },
      runners: {
        fixer: { command: agentScript(dir, 'fixer', FIX), usage: 'codex-jsonl' },
      },
      prices: { cheap: { input: 1, output: 10 } },
    }),
  );
  const variantsPath = path.join(dir, 'bench/variants.json');
  fs.writeFileSync(
    variantsPath,
    JSON.stringify([
      { name: 'nothing', runner: 'noop' },
      { name: 'fixer', runner: 'fixer', model: 'cheap' },
    ]),
  );
  return { ...fixture, configPath, variantsPath };
}

describe('variants', () => {
  it('runs several variants on the same tasks, reports and compares them', async () => {
    const { configPath, variantsPath, repo } = project();
    await main([
      'run',
      '--config',
      configPath,
      '--variants',
      variantsPath,
      '--run-id',
      'both',
      '--trials',
      '2',
    ]);
    const records = readRecords(path.join(repo.dir, 'bench/results/both.jsonl'));
    // Task by task, variant by variant: the variants share conditions.
    expect(records.map((record) => `${record.variant}#${record.trial}`)).toEqual([
      'nothing#1',
      'nothing#2',
      'fixer#1',
      'fixer#2',
    ]);
    // Codex-style usage has tokens and no cost: estimated from the config's prices ($3).
    expect(records[2]).toMatchObject({ passed: true, costEstimated: true });
    expect(records[2]?.usage.costUsd).toBeCloseTo(3);

    const report = fs.readFileSync(path.join(repo.dir, 'bench/results/both.md'), 'utf8');
    expect(report).toContain('| Variant | Pass rate |');
    expect(report).toMatch(/\| fixer \| \*\*100\.0%\*\* \(2\/2\) .*\$6\.00 \(est\.\)/);
    expect(report).toContain('## fixer vs nothing');
    expect(report).toContain('| lowercase-slugs | 0/2 | 2/2 |');
    expect(output.join('\n')).toMatch(/fixer: .*100\.0%/);

    const html = fs.readFileSync(path.join(repo.dir, 'bench/results/both.html'), 'utf8');
    expect(html).toMatch(/^<!DOCTYPE html>/);
    expect(html).toContain('Pass rate by variant');
    expect(html).toContain('fixer vs nothing');
    expect(html).not.toMatch(/<(link|img)\b|src=|https?:\/\//); // self-contained: nothing to fetch

    output = [];
    await main(['compare', path.join(repo.dir, 'bench/results/both.jsonl')]);
    expect(output.join('\n')).toMatch(/fixer vs nothing/);
    expect(output.join('\n')).toMatch(/Fixed: lowercase-slugs/);
  });

  it('refuses mixed or ambiguous variant options', async () => {
    const { configPath, variantsPath } = project();
    await main(['run', '--config', configPath, '--variants', variantsPath, '--runner', 'gold']);
    expect(errors.join('\n')).toMatch(/not both/);
    expect(process.exitCode).toBe(2);

    const { task, repo } = jsSlugRepo();
    cleanups.push(repo.cleanup);
    const config = testConfig(repo.dir, {
      checks: [{ name: 't', run: 'true', failureMode: 'x' }],
    });
    await expect(
      runBench({
        config,
        tasks: [TaskSchema.parse(task)],
        variants: [{ runner: 'gold' }, { runner: 'gold' }],
      }),
    ).rejects.toThrow(/both called "gold"/);
  });
});
