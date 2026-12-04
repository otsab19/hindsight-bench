import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ResolvedConfig, resolveConfig } from '../src/config/load.js';
import { type ConfigInput, ConfigSchema } from '../src/config/schema.js';

export interface TestRepo {
  dir: string;
  /** Write files (null deletes), commit, and return the commit id. */
  commit(files: Record<string, string | null>, message: string): string;
  cleanup(): void;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

export function makeRepo(): TestRepo {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hindsight-test-repo-'));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  git(dir, ['config', 'user.name', 'test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  return {
    dir,
    commit(files, message) {
      for (const [file, content] of Object.entries(files)) {
        const target = path.join(dir, file);
        if (content === null) fs.rmSync(target, { force: true });
        else {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, content);
        }
      }
      git(dir, ['add', '-A']);
      git(dir, ['commit', '-q', '-m', message]);
      return git(dir, ['rev-parse', 'HEAD']);
    },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** A config for a test repo (sandboxes under the OS temp folder, results in the repo). */
export function testConfig(
  repoDir: string,
  input: Partial<ConfigInput> & Pick<ConfigInput, 'checks'>,
): ResolvedConfig {
  const config = ConfigSchema.parse({
    results: '.bench-results',
    tasks: 'bench/tasks.json',
    ...input,
  });
  return resolveConfig(config, path.join(repoDir, 'hindsight.config.json'));
}

/** A small JavaScript project with one bug (slugs keep upper case) and the commit that fixes it. */
export function jsSlugRepo() {
  const repo = makeRepo();
  const preFix = repo.commit(
    {
      'package.json':
        '{ "name": "slugs", "type": "module", "scripts": { "test": "node --test" } }\n',
      'src/slug.js': "export const slug = (text) => text.trim().replace(/\\s+/g, '-');\n",
      'test/basic.test.mjs':
        "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { slug } from '../src/slug.js';\n\ntest('joins words', () => assert.equal(slug('a b'), 'a-b'));\n",
    },
    'start',
  );
  const fix = repo.commit(
    {
      'src/slug.js':
        "export const slug = (text) => text.trim().toLowerCase().replace(/\\s+/g, '-');\n",
      'test/slug.test.mjs':
        "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { slug } from '../src/slug.js';\n\ntest('lower case', () => assert.equal(slug('Hello World'), 'hello-world'));\n",
      'docs/changelog.md': 'Slugs are lower case.\n',
    },
    'fix: slugs are lower case',
  );
  const task = {
    id: 'lowercase-slugs',
    title: 'Slugs should be lower case',
    category: 'string-handling',
    preFix,
    fix,
    hiddenTests: ['test/slug.test.mjs'],
    regressionTests: ['test/basic.test.mjs'],
    prompt: 'slug("Hello World") returns "Hello-World"; links need "hello-world".',
  };
  return { repo, preFix, fix, task };
}

/** A fake agent: a Node script run in the sandbox (the `command` runner). */
export function agentScript(repoDir: string, name: string, source: string): string {
  const file = path.join(repoDir, '..', `${path.basename(repoDir)}-${name}.mjs`);
  fs.writeFileSync(file, source);
  return `node ${file}`;
}
