import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { CheckInput } from '../src/config/schema.js';
import type { RunManifest } from '../src/results/store.js';
import { runBench } from '../src/run.js';
import { CONTAINER_LABEL } from '../src/sandbox/container.js';
import { TaskSchema } from '../src/tasks/schema.js';
import { validateTasks } from '../src/validate.js';
import { makeRepo, testConfig } from './helpers.js';

const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore', timeout: 20_000 }).status === 0;
const IMAGE = 'alpine:3.24';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

/** A shell project (alpine has no Node): greet.sh forgets the comma and the "!". */
function setup(checks: CheckInput[], deps: Record<string, unknown> = { strategy: 'none' }) {
  const repo = makeRepo();
  cleanups.push(repo.cleanup);
  const preFix = repo.commit({ 'src/greet.sh': 'echo "hello $1"\n' }, 'start');
  const fix = repo.commit(
    {
      'src/greet.sh': 'echo "Hello, $1!"\n',
      'test/greet_test.sh':
        'out=$(sh src/greet.sh Ada)\n[ "$out" = "Hello, Ada!" ] || { echo "got: $out"; exit 1; }\n',
    },
    'fix: greet properly',
  );
  const config = testConfig(repo.dir, {
    checks,
    sandbox: { container: { image: IMAGE, cpus: 1, memory: '64m' }, deps },
  });
  const task = TaskSchema.parse({
    id: 'greet',
    title: 'Greeting',
    preFix,
    fix,
    hiddenTests: ['test/greet_test.sh'],
    prompt: 'greet.sh Ada prints "hello Ada"; it should print "Hello, Ada!".',
  });
  return { config, task };
}

const TESTS: CheckInput = {
  name: 'tests',
  run: 'sh {hiddenTests}',
  failureMode: 'hidden_test_fail',
};

describe.skipIf(!dockerUp)('container sandbox', () => {
  it('validates a task with its checks in the container', async () => {
    // /etc/alpine-release exists only in the container: a check on the host would fail.
    const { config, task } = setup([
      { name: 'in-container', run: 'test -f /etc/alpine-release', failureMode: 'host' },
      TESTS,
    ]);
    const [result] = await validateTasks({ config, tasks: [task] });
    expect(result?.verdict, result?.reason).toBe('ok');
    expect(result?.noop.failureMode).toBe('hidden_test_fail');
  });

  it('cuts the network, limits memory, runs as you, and passes no host variables', async () => {
    const previous = process.env.HINDSIGHT_TEST_SECRET;
    process.env.HINDSIGHT_TEST_SECRET = 'host-only-value';
    cleanups.push(() => {
      if (previous === undefined) delete process.env.HINDSIGHT_TEST_SECRET;
      else process.env.HINDSIGHT_TEST_SECRET = previous;
    });
    const probe = [
      // No routes: nothing can leave the container (loopback still works).
      'echo "routes: $(tail -n +2 /proc/net/route | wc -l)"',
      'echo "memory: $(cat /sys/fs/cgroup/memory.max)"',
      'echo "uid: $(id -u)"',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell default, not a template
      'echo "secret: ${HINDSIGHT_TEST_SECRET:-unset} ci: $CI design: $DESIGN"',
      'echo "deps: $(cat .deps/where)"',
      'exit 1',
    ].join('; ');
    const { config, task } = setup(
      [{ name: 'probe', run: probe, failureMode: 'probe', env: { DESIGN: 'dark' } }],
      {
        strategy: 'install',
        install: 'mkdir -p .deps && cat /etc/alpine-release > .deps/where',
        paths: ['.deps'],
      },
    );
    const { records, manifestPath } = await runBench({
      config,
      tasks: [task],
      variants: [{ runner: 'gold' }],
      runId: 'probe',
    });
    const output = records[0]?.checks[0]?.output ?? '';
    expect(output).toMatch(/^routes: 0$/m);
    expect(output).toContain(`memory: ${64 * 1024 * 1024}`);
    expect(output).toContain(`uid: ${process.getuid?.()}`);
    expect(output).toContain('secret: unset ci: true design: dark');
    expect(output).toMatch(/^deps: 3\.24/m);
    // The install ran in the container too, and stays out of the agent's changes.
    expect(records[0]?.changedFiles).toEqual(['src/greet.sh']);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as RunManifest;
    expect(manifest.container).toMatchObject({
      image: IMAGE,
      network: 'none',
      cpus: 1,
      memory: '64m',
      imageId: expect.stringMatching(/^sha256:/),
    });
  });

  it('stops the container when a check times out', async () => {
    const { config, task } = setup([
      { name: 'hangs', run: 'sleep 60', failureMode: 'hang', timeoutSec: 2 },
    ]);
    const started = Date.now();
    const { records } = await runBench({
      config,
      tasks: [task],
      variants: [{ runner: 'gold' }],
      runId: 'hang',
    });
    expect(records[0]).toMatchObject({ failureMode: 'hang', summary: 'hangs timed out.' });
    expect(Date.now() - started).toBeLessThan(30_000);
    const left = spawnSync('docker', ['ps', '-aq', '--filter', `label=${CONTAINER_LABEL}`], {
      encoding: 'utf8',
    });
    expect(left.stdout.trim()).toBe('');
  });
});
