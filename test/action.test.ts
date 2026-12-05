import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentScript, jsSlugRepo } from './helpers.js';

const ROOT = path.resolve(import.meta.dirname, '..');
// The CLI from source (jiti is a dependency), so the test needs no build.
const CLI = `node ${path.join(ROOT, 'node_modules/jiti/lib/jiti-cli.mjs')} ${path.join(ROOT, 'src/cli/bin.ts')}`;

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

/**
 * A repository whose pull request changes AGENTS.md, and an agent that fixes the bug unless its
 * rules say BREAK: the PR's rules regress all six tasks, enough to be significant.
 */
function setup() {
  const fixture = jsSlugRepo();
  const { repo } = fixture;
  cleanups.push(repo.cleanup);
  const agent = agentScript(
    repo.dir,
    'ruled',
    `import fs from 'node:fs';
const rules = fs.existsSync('AGENTS.md') ? fs.readFileSync('AGENTS.md', 'utf8') : '';
if (!rules.includes('BREAK'))
  fs.writeFileSync('src/slug.js', "export const slug = (text) => text.trim().toLowerCase().replace(/\\\\s+/g, '-');\\n");`,
  );
  const tasks = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ ...fixture.task, id }));
  const base = repo.commit(
    {
      'AGENTS.md': 'Keep changes small.\n',
      'bench/tasks.json': JSON.stringify({ tasks }),
      'hindsight.config.json': JSON.stringify({
        checks: [
          { name: 'hidden', run: 'node --test {hiddenTests}', failureMode: 'hidden_test_fail' },
        ],
        runners: { ruled: { command: agent } },
      }),
    },
    'add the benchmark',
  );
  repo.commit({ 'AGENTS.md': 'Keep changes small.\nBREAK\n' }, 'rules: a risky change');

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hindsight-action-'));
  cleanups.push(() => fs.rmSync(temp, { recursive: true, force: true }));
  const bin = path.join(temp, 'bin');
  fs.mkdirSync(bin);
  const ghLog = path.join(temp, 'gh.log');
  // A fake gh: logs each call, keeps the comment body, lists GH_EXISTING as the earlier comment.
  fs.writeFileSync(
    path.join(bin, 'gh'),
    `#!/usr/bin/env bash
echo "$*" >> "${ghLog}"
for arg in "$@"; do case "$arg" in body=@*) cat "\${arg#body=@}" > "${ghLog}.body";; esac; done
if [ "$2" != "-X" ]; then echo "\${GH_EXISTING:-}"; fi
`,
    { mode: 0o755 },
  );

  const run = (env: Record<string, string> = {}) => {
    const outputs = path.join(temp, 'outputs');
    const summary = path.join(temp, 'summary.md');
    fs.rmSync(outputs, { force: true });
    fs.rmSync(summary, { force: true });
    fs.rmSync(ghLog, { force: true });
    const result = spawnSync('bash', [path.join(ROOT, 'action/run.sh')], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: outputs,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_REPOSITORY: 'acme/app',
        HB_PR_NUMBER: '7',
        HB_RUNNER: 'ruled',
        HB_BASE_REF: base,
        HB_CONCURRENCY: '3',
        HB_CLI: CLI,
        ...env,
      },
    });
    const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
    return {
      status: result.status,
      log: `${result.stdout}\n${result.stderr}`,
      outputs: read(outputs),
      summary: read(summary),
      gh: read(ghLog),
      body: read(`${ghLog}.body`),
    };
  };
  return { run, repo };
}

describe('GitHub Action', () => {
  it('compares the base rules with the PR rules, comments, and fails on a regression', () => {
    const { run } = setup();
    const first = run();
    expect(first.status, first.log).toBe(1);
    expect(first.log).toContain('::error::The rules in this pull request are significantly worse');
    expect(first.outputs).toContain('skipped=false');
    expect(first.outputs).toContain('regression=true');
    expect(first.outputs).toMatch(/report=.*hindsight-bench\/results\/pr\.md/);
    expect(first.gh).toContain('-X POST repos/acme/app/issues/7/comments');
    expect(first.body.startsWith('<!-- hindsight-bench -->\n## hindsight-bench: `AGENTS.md`')).toBe(
      true,
    );
    expect(first.body).toContain('## this PR vs base');
    expect(first.body).toMatch(/\*\*Worse: -100 pts pass rate/);
    expect(first.summary).toBe(first.body);

    // The next push edits the same comment; with fail-on-regression off, the job passes.
    const second = run({ GH_EXISTING: '99', HB_FAIL_ON_REGRESSION: 'false' });
    expect(second.status, second.log).toBe(0);
    expect(second.gh).toContain('-X PATCH repos/acme/app/issues/comments/99');
    expect(second.outputs).toContain('regression=true');
  });

  it('skips when the rules file did not change, and refuses to run without a base', () => {
    const { run, repo } = setup();
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' });
    const same = run({ HB_BASE_REF: head.stdout.trim() });
    expect(same.status, same.log).toBe(0);
    expect(same.log).toContain('AGENTS.md is the same as on the base branch');
    expect(same.outputs).toContain('skipped=true');
    expect(same.gh).toBe('');

    const noBase = run({ HB_BASE_REF: '' });
    expect(noBase.status).toBe(2);
    expect(noBase.log).toContain('::error::No base commit');
  });
});
