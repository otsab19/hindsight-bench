import fs from 'node:fs';
import path from 'node:path';
import { saveTasks } from './tasks/load.js';

export type ProjectKind = 'javascript' | 'python' | 'go';

interface Detected {
  kinds: ProjectKind[];
  typescript: boolean;
  typecheckScript: boolean;
  testRunner: 'jest' | 'vitest' | 'node' | null;
  eslint: boolean;
}

export function detectProject(dir: string): Detected {
  const has = (file: string) => fs.existsSync(path.join(dir, file));
  const kinds: ProjectKind[] = [];
  let typescript = false;
  let typecheckScript = false;
  let testRunner: Detected['testRunner'] = null;
  let eslint = false;
  if (has('package.json')) {
    kinds.push('javascript');
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    typescript = has('tsconfig.json') || 'typescript' in deps;
    typecheckScript = Boolean(pkg.scripts?.typecheck);
    if ('vitest' in deps) testRunner = 'vitest';
    else if ('jest' in deps) testRunner = 'jest';
    else testRunner = 'node';
    eslint = 'eslint' in deps;
  }
  if (has('pyproject.toml') || has('setup.py') || has('setup.cfg') || has('requirements.txt'))
    kinds.push('python');
  if (has('go.mod')) kinds.push('go');
  return { kinds, typescript, typecheckScript, testRunner, eslint };
}

function checksFor(detected: Detected): string[] {
  const checks: string[] = [];
  if (detected.kinds.includes('javascript')) {
    if (detected.typescript) {
      const run = detected.typecheckScript ? 'npm run typecheck' : 'npx tsc --noEmit';
      checks.push(`{ name: 'typecheck', run: '${run}', failureMode: 'compile' }`);
    }
    if (detected.eslint) {
      checks.push(
        "{ name: 'lint', run: 'npx eslint --max-warnings=0 {changedFiles}', failureMode: 'lint', changedFiles: ['*.js', '*.jsx', '*.ts', '*.tsx', '*.mjs', '*.cjs'] }",
      );
    }
    const test = {
      jest: 'npx jest --runInBand',
      vitest: 'npx vitest run',
      node: 'node --test',
    }[detected.testRunner ?? 'node'];
    const env = "{ TZ: 'UTC', LANG: 'en_US.UTF-8' }";
    checks.push(
      `{ name: 'hidden-tests', run: '${test} {hiddenTests}', failureMode: 'hidden_test_fail', env: ${env} }`,
    );
    checks.push(
      `{ name: 'regression', run: '${test} {regressionTests}', failureMode: 'regression', env: ${env} }`,
    );
  }
  if (detected.kinds.includes('python')) {
    const env = "{ TZ: 'UTC', LANG: 'en_US.UTF-8' }";
    checks.push("{ name: 'compile', run: 'python3 -m compileall -q .', failureMode: 'compile' }");
    checks.push(
      `{ name: 'hidden-tests', run: 'python3 -m pytest -q {hiddenTests}', failureMode: 'hidden_test_fail', env: ${env} }`,
    );
    checks.push(
      `{ name: 'regression', run: 'python3 -m pytest -q {regressionTests}', failureMode: 'regression', env: ${env} }`,
    );
  }
  if (detected.kinds.includes('go')) {
    const env = "{ TZ: 'UTC', LANG: 'en_US.UTF-8' }";
    checks.push("{ name: 'build', run: 'go build ./...', failureMode: 'compile' }");
    checks.push("{ name: 'vet', run: 'go vet ./...', failureMode: 'lint' }");
    checks.push(
      `{ name: 'hidden-tests', run: 'go test {hiddenTestDirs}', failureMode: 'hidden_test_fail', env: ${env} }`,
    );
    checks.push(
      `{ name: 'regression', run: 'go test {regressionTestDirs}', failureMode: 'regression', env: ${env} }`,
    );
  }
  if (checks.length === 0) {
    checks.push(
      "{ name: 'hidden-tests', run: 'echo \"set your test command\" && exit 1 # {hiddenTests}', failureMode: 'hidden_test_fail' }",
    );
  }
  return checks;
}

export function configSource(detected: Detected): string {
  const deps = detected.kinds.includes('javascript')
    ? "deps: { strategy: 'clone', paths: ['node_modules'] }"
    : "deps: { strategy: 'none' }";
  return `// hindsight-bench: benchmark coding agents on this repository's past fixes.
// Next: \`npx hindsight-bench task add <fix commit>\`, then \`npx hindsight-bench validate\`.

/** @type {import('hindsight-bench').ConfigInput} */
export default {
  tasks: 'bench/tasks.json',
  results: 'bench/results',
  sandbox: {
    ${deps},
    // Untracked files the tests need, copied into each sandbox:
    copy: [],
    // The rules file \`--rules\` replaces in each sandbox:
    rulesFile: 'AGENTS.md',
  },
  // Run in order after the agent finishes; the first to fail decides the failure mode.
  checks: [
${checksFor(detected)
  .map((check) => `    ${check},`)
  .join('\n')}
  ],
  // Files of the real fix the gold runner leaves out:
  gold: { ignore: ['docs/', '*.md'] },
};
`;
}

/** Write a starter config, an empty tasks file and the results ignore rule. */
export function initProject(
  dir: string,
  { force = false } = {},
): { created: string[]; skipped: string[] } {
  const created: string[] = [];
  const skipped: string[] = [];
  const detected = detectProject(dir);

  const configPath = path.join(dir, 'hindsight.config.mjs');
  if (fs.existsSync(configPath) && !force) skipped.push('hindsight.config.mjs');
  else {
    fs.writeFileSync(configPath, configSource(detected));
    created.push('hindsight.config.mjs');
  }

  const tasksPath = path.join(dir, 'bench', 'tasks.json');
  if (fs.existsSync(tasksPath)) skipped.push('bench/tasks.json');
  else {
    fs.mkdirSync(path.dirname(tasksPath), { recursive: true });
    saveTasks(tasksPath, []);
    created.push('bench/tasks.json');
  }

  const gitignore = path.join(dir, '.gitignore');
  const rule = 'bench/results/';
  const current = fs.existsSync(gitignore) ? fs.readFileSync(gitignore, 'utf8') : '';
  if (!current.split('\n').some((line) => line.trim() === rule)) {
    fs.appendFileSync(
      gitignore,
      `${current && !current.endsWith('\n') ? '\n' : ''}# hindsight-bench runs\n${rule}\n`,
    );
    created.push('.gitignore (bench/results/)');
  }
  return { created, skipped };
}
