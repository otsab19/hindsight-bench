import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runBench } from '../src/run.js';
import { TaskSchema } from '../src/tasks/schema.js';
import { REDACTED, redactSecrets } from '../src/util/redact.js';
import { agentScript, jsSlugRepo, testConfig } from './helpers.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

// Built at run time, so the source holds nothing a secret scanner would flag.
const GITHUB_TOKEN = `ghp_${'Ab3'.repeat(12)}`;
const STRIPE_KEY = ['sk', 'live', 'Zx9'.repeat(8)].join('_');
const ENV_SECRET = 'not-a-real-value-0451';

describe('redactSecrets', () => {
  it('redacts secret formats, secret-named assignments and secret environment values', () => {
    const env = { DEPLOY_API_KEY: ENV_SECRET, SHORT_TOKEN: 'abc', HOME: '/home/someone' };
    const cases: Array<[string, string]> = [
      [`token ${GITHUB_TOKEN} used`, `token ${REDACTED} used`],
      [`STRIPE=${STRIPE_KEY}`, `STRIPE=${REDACTED}`],
      [`sk-ant-api03-${'x'.repeat(40)}`, REDACTED],
      [`AKIA${'Q'.repeat(16)}`, REDACTED],
      [`value: ${ENV_SECRET}!`, `value: ${REDACTED}!`],
      ['Authorization: Bearer abc.def.ghi', `Authorization: Bearer ${REDACTED}`],
      [
        'git clone https://bot:hunter2hunter2@example.com/r',
        `git clone https://bot:${REDACTED}@example.com/r`,
      ],
      ['DATABASE_PASSWORD=supersecret99', `DATABASE_PASSWORD=${REDACTED}`],
      ['"clientSecret": "AbCdEf123456"', `"clientSecret": "${REDACTED}"`],
      [
        '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNz\n-----END OPENSSH PRIVATE KEY-----',
        REDACTED,
      ],
    ];
    for (const [input, expected] of cases) expect(redactSecrets(input, env)).toBe(expected);
  });

  it('leaves ordinary test output alone', () => {
    const output = [
      'AssertionError: expected "Hello-World" to equal "hello-world"',
      '    at Object.<anonymous> (/repo/src/auth/session.test.js:12:5)',
      'max_tokens: 1000, inputTokens: 1234567890',
      'tokenizer = cl100k_base_long',
      'expected token to be "x"',
      'home is /home/someone, short is abc',
    ].join('\n');
    expect(redactSecrets(output, { SHORT_TOKEN: 'abc', HOME: '/home/someone' })).toBe(output);
  });
});

describe('results hold no secrets', () => {
  function setup() {
    const fixture = jsSlugRepo();
    cleanups.push(fixture.repo.cleanup);
    const previous = process.env.HINDSIGHT_TEST_API_KEY;
    process.env.HINDSIGHT_TEST_API_KEY = ENV_SECRET;
    cleanups.push(() => {
      if (previous === undefined) delete process.env.HINDSIGHT_TEST_API_KEY;
      else process.env.HINDSIGHT_TEST_API_KEY = previous;
    });
    const { dir } = fixture.repo;
    // The agent fixes the bug, adds a config file with a key, and prints its environment's key.
    const agent = agentScript(
      dir,
      'leaky-agent',
      `import fs from 'node:fs';
fs.writeFileSync('src/slug.js', "export const slug = (text) => text.trim().toLowerCase().replace(/\\\\s+/g, '-');\\n");
fs.writeFileSync('src/keys.js', 'export const STRIPE = "' + ${JSON.stringify(STRIPE_KEY)} + '";\\n');
console.log('using key ' + process.env.HINDSIGHT_TEST_API_KEY);`,
    );
    // A check that fails and prints secrets: failed checks keep their output.
    const check = agentScript(
      dir,
      'leaky-check',
      `console.log('env key: ' + process.env.HINDSIGHT_TEST_API_KEY);
console.log('token: ' + ${JSON.stringify(GITHUB_TOKEN)});
process.exit(1);`,
    );
    const config = testConfig(dir, {
      checks: [{ name: 'leaky', run: check, failureMode: 'leak' }],
      runners: { leaky: { command: agent } },
    });
    return { config, task: TaskSchema.parse(fixture.task) };
  }

  it('redacts check output and transcripts, and writes the diff only with includeDiffs', async () => {
    const { config, task } = setup();
    const { records } = await runBench({
      config,
      tasks: [task],
      variants: [{ runner: 'leaky' }],
      runId: 'diffs',
      includeDiffs: true,
    });
    const [record] = records;
    expect(record?.failureMode).toBe('leak');
    const output = record?.checks[0]?.output ?? '';
    expect(output).toContain(`env key: ${REDACTED}`);
    expect(output).toContain(`token: ${REDACTED}`);

    const transcript = fs.readFileSync(
      path.join(config.resultsDir, record?.transcriptPath ?? ''),
      'utf8',
    );
    expect(transcript).toContain(`using key ${REDACTED}`);

    expect(record?.diffPath).toBe('diffs/lowercase-slugs.leaky.1.diff');
    const diff = fs.readFileSync(path.join(config.resultsDir, record?.diffPath ?? ''), 'utf8');
    expect(diff).toContain('+export const slug = (text) => text.trim().toLowerCase()');
    expect(diff).toContain(`+export const STRIPE = "${REDACTED}";`);
    // Taken before grading: the hidden tests that go in afterwards are not the agent's change.
    expect(diff).not.toContain('test/slug.test.mjs');

    const everything = [
      fs.readFileSync(path.join(config.resultsDir, 'diffs.jsonl'), 'utf8'),
      transcript,
      diff,
    ].join('\n');
    for (const secret of [ENV_SECRET, GITHUB_TOKEN, STRIPE_KEY])
      expect(everything).not.toContain(secret);

    const plain = await runBench({
      config,
      tasks: [task],
      variants: [{ runner: 'leaky' }],
      runId: 'no-diffs',
    });
    expect(plain.records[0]?.diffPath).toBeUndefined();
    expect(fs.readdirSync(path.join(config.resultsDir, 'no-diffs'))).toEqual([
      'lowercase-slugs.leaky.1.txt',
    ]);
  });
});
