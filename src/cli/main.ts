import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from '../config/load.js';
import { initProject } from '../init.js';
import {
  COMPARABILITY_FIELDS,
  type ComparabilityField,
  checkComparability,
} from '../report/comparability.js';
import { type HtmlReportOptions, htmlReport } from '../report/html.js';
import { compareSection, pct, runReport, seconds, usd } from '../report/markdown.js';
import {
  compare,
  filterBySplit,
  hasHoldoutTasks,
  splitByVariant,
  summarize,
} from '../report/summary.js';
import { ResultsError, readManifest, readRecords, type TrialRecord } from '../results/store.js';
import { runBench, type Variant, variantName } from '../run.js';
import { removeLiveContainers } from '../sandbox/container.js';
import { createSandbox, removeLiveSandboxes, SetupError } from '../sandbox/index.js';
import { addTask, assertNewTaskId, draftTask } from '../tasks/add.js';
import { DRAFT_FILE, draftPrompt } from '../tasks/draft.js';
import { lintPromptDrift, lintRulesFile, lintTask } from '../tasks/lint.js';
import { loadTasks, loadTasksFile, saveTasks, selectTasks, TasksError } from '../tasks/load.js';
import { TaskSchema } from '../tasks/schema.js';
import { suggestTasks } from '../tasks/suggest.js';
import { killRunningProcesses } from '../util/exec.js';
import { validateTasks } from '../validate.js';
import { loadVariants, VariantsError } from '../variants.js';
import { VERSION } from '../version.js';

const tty = process.stdout.isTTY;
const paint = (code: number) => (text: string) => (tty ? `\u001b[${code}m${text}\u001b[0m` : text);
const green = paint(32);
const red = paint(31);
const yellow = paint(33);
const dim = paint(2);
const bold = paint(1);

const HELP = `hindsight-bench ${VERSION}: benchmark coding agents on your repository's past fixes

Usage: hindsight <command> [options]

Commands
  init                      Write a starter config (JS/TS, Python or Go), tasks file and .gitignore rule
  task add <fix-commit>     Draft a task from a commit that fixed a bug (with its tests)
  task suggest              List past commits that would make good tasks
  task lint                 Check prompts, hidden tests, post-failure edits, and rules files for leaks
  validate                  Check tasks are fair: unchanged code fails, the real fix passes
  run --runner <name>       Run an agent on the tasks and grade it
  compare <base> <next>     Compare two runs (.jsonl): flips, significance, cost
                            (or one variants run: each variant against the first)
  report <run>              Markdown (or --html) report of a run (.jsonl)
  sandbox <task-id>         Make a task's sandbox and keep it, to try a task by hand

Common options
  --config <file>           Config file (default: hindsight.config.{ts,mjs,js,json} here)
  --tasks a,b               Only these task ids          --limit <n>   Only the first n tasks
  -h, --help                Help                         -v, --version

run
  --runner <name>           claude-code | codex | gold | noop | a runner from your config
  --model <model>           Passed to the agent CLI
  --rules <file>            Put this rules file (AGENTS.md…) in every sandbox
  --variants <file>         Several variants (JSON list) on the same tasks, in one run
  --trials <n>              Attempts per task (default 1); 3+ gives pass@k and pass^k
  --concurrency <n>         Tasks run at once (default 1); checks mustn't share ports or databases
  --grade-concurrency <n>   Sandboxes graded at once (default 1); keeps parallel checks from timing out
  --timeout-sec <n>         Agent time limit per attempt (default 600)
  --max-budget-usd <n>      Per-attempt budget (claude-code)
  --arg <value>             Extra argument for the agent CLI (repeatable)
  --run-id <id>             Result file name (default: time + variant)
  --resume <run.jsonl>      Resume an unfinished run; refuses if any task or setup changed
  --results-dir <dir>       Where results go (default: the config's results folder)
  --compare <base.jsonl>    Add a comparison with an earlier run to the report
  --allow-changes <fields>  Allow comparability differences (suite,taskHash,timeout,env,concurrency)
  --split <all|dev|holdout> Split used for --compare (default: holdout when present, else all)
  --min-pass-rate <0..1>    Exit 1 when the pass rate is lower (for CI)
  --keep-sandboxes          Keep each sandbox, to look at what the agent did
  --include-diffs           Save each agent's change as a .diff beside its transcript
  --include-flaky           Also run tasks marked flaky

validate
  --repeat <n>              Apply the real fix n times; a fix that passes only sometimes is flaky
  --concurrency <n>         Tasks validated at once (default 1)
  --mark-flaky              Record flaky tasks in the tasks file (run skips them)

task add <fix-commit>
  --id <id> --title <text> --category <name> --tests a,b --prompt <text>
  --draft-prompt            Have an agent draft the prompt from the commit message and tests
  --runner <name> --model   The agent that drafts it (default claude-code)

task suggest
  --since <date>            Only commits since then ("6.months", "2026-01-01")
  --since-last-run          Only commits since the latest run's timestamp
  --limit <n>               How many to list (default 20)
  --any-message             Also commits whose message doesn't sound like a fix

task lint
  --since <run.jsonl>       Flag tasks whose prompt changed after failing in that run
  --rules <file>            Flag rules that name identifiers only a task's fix introduces

report <run>
  --html                    A self-contained HTML page instead of Markdown
  --compare <base.jsonl>    Add a comparison with an earlier run
  --allow-changes <fields>  Allow comparability differences when using --compare
  --out <file>              Write to a file (.html implies --html)

compare <base> <next>
  --fail-on-regression      Exit 1 when the next run is significantly worse
  --allow-changes <fields>  Allow comparability differences (suite,taskHash,timeout,env,concurrency)
  --split <all|dev|holdout> Which split to compare (default: holdout when present, else all)
`;

const list = (value: string | undefined) =>
  value
    ? value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : undefined;
const number = (value: string | undefined, name: string) => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new UsageError(`--${name} must be a number.`);
  return parsed;
};

/** A whole number of at least 1 (`--trials`, `--limit`, `--repeat`). */
const positiveInteger = (value: string | undefined, name: string) => {
  const parsed = number(value, name);
  if (parsed !== undefined && (!Number.isInteger(parsed) || parsed < 1))
    throw new UsageError(`--${name} must be a whole number of 1 or more.`);
  return parsed;
};

class UsageError extends Error {
  override name = 'UsageError';
}

function parseAllowChanges(value: string | undefined): ComparabilityField[] {
  const items = list(value) ?? [];
  if (items.includes('all')) return [...COMPARABILITY_FIELDS];
  const valid = new Set<string>(COMPARABILITY_FIELDS);
  const bad = items.filter((item) => !valid.has(item));
  if (bad.length > 0) {
    throw new UsageError(
      `Unknown --allow-changes field(s): ${bad.join(', ')}. Valid: ${COMPARABILITY_FIELDS.join(', ')}, all.`,
    );
  }
  return items as ComparabilityField[];
}

function parseSplit(value: string | undefined): 'all' | 'dev' | 'holdout' | undefined {
  if (value === undefined) return undefined;
  if (value === 'all' || value === 'dev' || value === 'holdout') return value;
  throw new UsageError('--split must be all, dev, or holdout.');
}

function assertComparable(
  basePath: string,
  baseRecords: TrialRecord[],
  nextPath: string | null,
  nextRecords: TrialRecord[],
  allowChanges: ComparabilityField[],
): string[] {
  const report = checkComparability(baseRecords, nextRecords, {
    baseManifest: readManifest(basePath),
    nextManifest: nextPath ? readManifest(nextPath) : null,
    allowChanges,
  });
  if (!report.comparable) {
    const fields = [...new Set(report.blocking.map((issue) => issue.field))].join(',');
    const bullets = report.blocking.map((issue) => `- ${issue.message}`).join('\n');
    throw new UsageError(
      `These runs are not comparable:\n${bullets}\nPass --allow-changes ${fields} to compare anyway.`,
    );
  }
  return report.allowed.map(
    (issue) => `Comparability override (--allow-changes ${issue.field}): ${issue.message}`,
  );
}

function latestRunDate(resultsDir: string): string | null {
  if (!fs.existsSync(resultsDir)) return null;
  let newest: string | null = null;
  for (const file of fs.readdirSync(resultsDir)) {
    if (!file.endsWith('.manifest.json')) continue;
    try {
      const manifest = readManifest(path.join(resultsDir, file));
      if (manifest?.startedAt && (!newest || manifest.startedAt > newest)) {
        newest = manifest.startedAt;
      }
    } catch {
      // ignore malformed manifest
    }
  }
  return newest;
}

const DIFF_INLINE_LIMIT = 60_000;

/** Read redacted `.diff` files next to a run's JSONL (only present when `--include-diffs` was used). */
function diffResolver(resultsDir: string): HtmlReportOptions['diffs'] {
  const root = path.resolve(resultsDir);
  return (diffPath: string) => {
    const resolved = path.resolve(root, diffPath);
    if (!resolved.startsWith(`${root}${path.sep}`) || !fs.existsSync(resolved)) return null;
    const text = fs.readFileSync(resolved, 'utf8');
    return text.length > DIFF_INLINE_LIMIT
      ? `${text.slice(0, DIFF_INLINE_LIMIT)}\n… (truncated)`
      : text;
  };
}

function line(record: TrialRecord, position: { done: number; total: number }): string {
  const result = record.passed ? green('PASS') : red('FAIL');
  const mode = record.passed ? '' : ` ${yellow(record.failureMode)}`;
  const trial = record.trial > 1 ? ` #${record.trial}` : '';
  return `[${position.done}/${position.total}] ${result} ${record.taskId}${trial}${mode} ${dim(`${seconds(record.durationMs)} ${usd(record.usage.costUsd)}`)}`;
}

async function cmdInit(args: string[]) {
  const { values } = parseArgs({ args, options: { force: { type: 'boolean' } } });
  const { created, skipped } = initProject(process.cwd(), { force: values.force ?? false });
  for (const file of created) console.log(`${green('created')} ${file}`);
  for (const file of skipped)
    console.log(`${dim('kept   ')} ${file} ${dim('(exists; --force to replace the config)')}`);
  console.log(
    `\nNext: ${bold('hindsight task add <fix-commit>')}, then ${bold('hindsight validate')}.`,
  );
}

async function cmdTask(args: string[]) {
  const [sub, ...rest] = args;
  if (sub === 'add') return cmdTaskAdd(rest);
  if (sub === 'suggest') return cmdTaskSuggest(rest);
  if (sub === 'lint') return cmdTaskLint(rest);
  throw new UsageError(
    'Usage: hindsight task add <fix-commit> | hindsight task suggest | hindsight task lint',
  );
}

async function cmdTaskAdd(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      id: { type: 'string' },
      title: { type: 'string' },
      category: { type: 'string' },
      tests: { type: 'string' },
      prompt: { type: 'string' },
      'draft-prompt': { type: 'boolean' },
      runner: { type: 'string' },
      model: { type: 'string' },
    },
  });
  const fix = positionals[0];
  if (!fix) throw new UsageError('Which commit fixed the bug? hindsight task add <fix-commit>');
  const draft = values['draft-prompt'] ?? false;
  if (draft && values.prompt) throw new UsageError('Use --prompt or --draft-prompt, not both.');
  if (!draft && (values.runner || values.model))
    throw new UsageError('--runner and --model choose the agent for --draft-prompt.');
  const config = await loadConfig(values.config ? { configPath: values.config } : {});
  const tests = list(values.tests);
  const task = draftTask(config, {
    fix,
    ...(values.id ? { id: values.id } : {}),
    ...(values.title ? { title: values.title } : {}),
    ...(values.category ? { category: values.category } : {}),
    ...(tests ? { tests } : {}),
    ...(values.prompt ? { prompt: values.prompt } : {}),
  });
  let warnings: Array<{ message: string }> = [];
  if (draft) {
    // Checked first: drafting costs tokens, a taken id would waste them.
    assertNewTaskId(config, task.id);
    const runner = values.runner ?? 'claude-code';
    console.log(dim(`Drafting the prompt with ${runner}…`));
    const drafted = await draftPrompt(config, TaskSchema.parse(task), {
      runner,
      ...(values.model ? { model: values.model } : {}),
    });
    task.prompt = drafted.prompt;
    warnings = drafted.warnings;
    const cost = drafted.usage.costUsd !== null ? dim(` (${usd(drafted.usage.costUsd)})`) : '';
    console.log(
      `${green('drafted')} ${DRAFT_FILE}${cost}:\n\n  ${drafted.prompt.replaceAll('\n', '\n  ')}\n`,
    );
  } else if (values.prompt) {
    warnings = lintTask(config, TaskSchema.parse(task));
  }
  addTask(config, task);
  console.log(
    `${green('added')} ${task.id}: ${task.preFix} → ${task.fix}, hidden tests: ${task.hiddenTests.join(', ')}`,
  );
  for (const warning of warnings) console.log(`${yellow('warning')} ${warning.message}`);
  if (draft) {
    console.log(
      `${yellow('review')} the drafted prompt in ${path.relative(process.cwd(), config.tasksPath)}, then run ${bold(`hindsight validate --tasks ${task.id}`)}`,
    );
  } else if (!values.prompt) {
    console.log(
      `${yellow('edit')} its prompt in ${path.relative(process.cwd(), config.tasksPath)}, then run ${bold(`hindsight validate --tasks ${task.id}`)}`,
    );
  }
}

async function cmdTaskSuggest(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: 'string' },
      since: { type: 'string' },
      'since-last-run': { type: 'boolean' },
      limit: { type: 'string' },
      'any-message': { type: 'boolean' },
    },
  });
  if (values.since && values['since-last-run']) {
    throw new UsageError('Use --since or --since-last-run, not both.');
  }
  const limit = positiveInteger(values.limit, 'limit') ?? 20;
  const config = await loadConfig(values.config ? { configPath: values.config } : {});
  let since = values.since;
  if (values['since-last-run']) {
    const last = latestRunDate(config.resultsDir);
    if (!last) {
      throw new UsageError(
        `No previous runs found in ${config.resultsDir}; pass --since <date> instead.`,
      );
    }
    since = last;
  }
  let existing: string[] = [];
  try {
    existing = loadTasks(config.tasksPath).map((task) => task.fix);
  } catch {
    // no tasks file yet
  }
  const suggestions = suggestTasks(config, {
    ...(since ? { since } : {}),
    limit,
    anyMessage: values['any-message'] ?? false,
    exclude: existing,
  });
  if (suggestions.length === 0) {
    const used =
      existing.length > 0 ? ` (the ${existing.length} your tasks already use are left out)` : '';
    console.log(
      `No commits found that change both tests and code${used}. Try --any-message, an older --since, or check testFiles in the config.`,
    );
    return;
  }
  console.log(`Commits that change tests and code, smallest first:\n`);
  for (const suggestion of suggestions) {
    const files = `${suggestion.sourceFiles.length} file${suggestion.sourceFiles.length === 1 ? '' : 's'}, ${suggestion.sourceLines} lines`;
    console.log(`${bold(suggestion.fix.slice(0, 10))}  ${suggestion.subject}`);
    console.log(`            ${dim(`${files} · tests: ${suggestion.tests.join(', ')}`)}`);
  }
  console.log(`\nAdd one with ${bold('hindsight task add <commit>')}.`);
}

async function cmdTaskLint(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: 'string' },
      tasks: { type: 'string' },
      limit: { type: 'string' },
      since: { type: 'string' },
      rules: { type: 'string' },
    },
  });
  const ids = list(values.tasks);
  const limit = positiveInteger(values.limit, 'limit');
  const config = await loadConfig(values.config ? { configPath: values.config } : {});
  const tasks = selectTasks(loadTasks(config.tasksPath), {
    ...(ids ? { ids } : {}),
    ...(limit ? { limit } : {}),
    includeFlaky: true,
  });
  if (values.rules && !fs.existsSync(values.rules)) {
    throw new UsageError(`Rules file not found: ${values.rules}`);
  }
  let totalWarnings = 0;
  for (const task of tasks) {
    const warnings = lintTask(config, task);
    for (const warning of warnings) {
      totalWarnings += 1;
      console.log(`${yellow('warning')} [${task.id}] (${warning.kind}) ${warning.message}`);
    }
  }
  if (values.since) {
    for (const warning of lintPromptDrift(config, tasks, values.since)) {
      totalWarnings += 1;
      console.log(
        `${yellow('warning')} [${warning.taskId ?? 'run'}] (${warning.kind}) ${warning.message}`,
      );
    }
  }
  if (values.rules) {
    for (const warning of lintRulesFile(config, tasks, values.rules)) {
      totalWarnings += 1;
      console.log(
        `${yellow('warning')} [${warning.taskId ?? 'rules'}] (${warning.kind}) ${warning.message}`,
      );
    }
  }
  if (totalWarnings === 0) {
    console.log(`${green('ok')} Checked ${tasks.length} task(s): no warnings.`);
  } else {
    console.log(`\n${totalWarnings} warning(s) across ${tasks.length} task(s).`);
  }
}

async function cmdValidate(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: 'string' },
      tasks: { type: 'string' },
      limit: { type: 'string' },
      repeat: { type: 'string' },
      concurrency: { type: 'string' },
      'mark-flaky': { type: 'boolean' },
    },
  });
  const ids = list(values.tasks);
  const limit = positiveInteger(values.limit, 'limit');
  const repeat = positiveInteger(values.repeat, 'repeat') ?? 1;
  const concurrency = positiveInteger(values.concurrency, 'concurrency') ?? 1;
  const config = await loadConfig(values.config ? { configPath: values.config } : {});
  const all = loadTasks(config.tasksPath);
  const tasks = selectTasks(all, {
    ...(ids ? { ids } : {}),
    ...(limit ? { limit } : {}),
    includeFlaky: true,
  });
  console.log(
    `Validating ${tasks.length} task(s): with nothing changed each must ${red('FAIL')}, with the real fix ${green('PASS')}.\n`,
  );
  const results = await validateTasks({
    config,
    tasks,
    repeat,
    concurrency,
    onTask: (result, { done, total }) => {
      const verdict = { ok: green('OK    '), broken: red('BROKEN'), flaky: yellow('FLAKY ') }[
        result.verdict
      ];
      const noop = result.noop.passed ? red('pass') : green(`fail (${result.noop.failureMode})`);
      const goldPasses = result.gold.filter((record) => record.passed).length;
      const gold =
        goldPasses === result.gold.length
          ? green('pass')
          : red(`${goldPasses}/${result.gold.length} pass`);
      console.log(`[${done}/${total}] ${verdict} ${result.taskId}  noop: ${noop}  gold: ${gold}`);
      if (result.verdict !== 'ok') console.log(`        ${dim(result.reason)}`);
      for (const warning of result.warnings)
        console.log(`        ${yellow('warning')} ${warning.message}`);
    },
  });
  const broken = results.filter((result) => result.verdict === 'broken');
  const flaky = results.filter((result) => result.verdict === 'flaky');
  if (values['mark-flaky'] && flaky.length > 0) {
    const raw = JSON.parse(fs.readFileSync(config.tasksPath, 'utf8'));
    const entries: Array<Record<string, unknown>> = Array.isArray(raw) ? raw : raw.tasks;
    for (const entry of entries)
      if (flaky.some((result) => result.taskId === entry.id)) entry.flaky = true;
    saveTasks(config.tasksPath, entries);
    console.log(
      `\nMarked ${flaky.length} task(s) flaky in ${path.relative(process.cwd(), config.tasksPath)}.`,
    );
  }
  console.log(
    `\n${results.length - broken.length - flaky.length} ok, ${flaky.length} flaky, ${broken.length} broken.`,
  );
  if (broken.length > 0) process.exitCode = 1;
}

async function cmdRun(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: 'string' },
      runner: { type: 'string' },
      model: { type: 'string' },
      rules: { type: 'string' },
      variants: { type: 'string' },
      trials: { type: 'string' },
      concurrency: { type: 'string' },
      'grade-concurrency': { type: 'string' },
      tasks: { type: 'string' },
      limit: { type: 'string' },
      'timeout-sec': { type: 'string' },
      'max-budget-usd': { type: 'string' },
      arg: { type: 'string', multiple: true },
      'run-id': { type: 'string' },
      resume: { type: 'string' },
      'results-dir': { type: 'string' },
      compare: { type: 'string' },
      'allow-changes': { type: 'string' },
      split: { type: 'string' },
      'min-pass-rate': { type: 'string' },
      'keep-sandboxes': { type: 'boolean' },
      'include-diffs': { type: 'boolean' },
      'include-flaky': { type: 'boolean' },
    },
  });
  if (values.variants && (values.runner || values.model || values.rules))
    throw new UsageError('Use --variants or --runner/--model/--rules, not both.');
  if (!values.runner && !values.variants)
    throw new UsageError(
      'Which agent? --runner claude-code | codex | gold | noop | <your runner>, or --variants <file>',
    );
  // Options first: a typo shouldn't wait for the config and tasks to load.
  const ids = list(values.tasks);
  const limit = positiveInteger(values.limit, 'limit');
  const trials = positiveInteger(values.trials, 'trials') ?? 1;
  const concurrency = positiveInteger(values.concurrency, 'concurrency') ?? 1;
  const gradeConcurrency = positiveInteger(values['grade-concurrency'], 'grade-concurrency') ?? 1;
  const timeoutSec = number(values['timeout-sec'], 'timeout-sec') ?? 600;
  const maxBudgetUsd = number(values['max-budget-usd'], 'max-budget-usd');
  const minPassRate = number(values['min-pass-rate'], 'min-pass-rate');
  const allowChanges = parseAllowChanges(values['allow-changes']);
  const requestedSplit = parseSplit(values.split);
  if (values.resume && values['run-id']) {
    throw new UsageError('Use --resume or --run-id, not both.');
  }
  const variants: Variant[] = values.variants
    ? loadVariants(values.variants)
    : [
        {
          runner: values.runner as string,
          ...(values.model ? { model: values.model } : {}),
          rules: values.rules ? path.resolve(values.rules) : null,
          extraArgs: values.arg ?? [],
          ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
        },
      ];
  if (values.compare && variants.length > 1)
    throw new UsageError(
      '--compare takes a one-variant run; a variants run compares with its first.',
    );
  const loaded = await loadConfig(values.config ? { configPath: values.config } : {});
  const resultsDir = values['results-dir'];
  const config = resultsDir ? { ...loaded, resultsDir: path.resolve(resultsDir) } : loaded;
  const tasksFile = loadTasksFile(config.tasksPath);
  const tasks = selectTasks(tasksFile.tasks, {
    ...(ids ? { ids } : {}),
    ...(limit ? { limit } : {}),
    includeFlaky: values['include-flaky'] ?? false,
  });
  if (tasks.length === 0) throw new UsageError('No tasks to run.');
  const atOnce = concurrency > 1 ? `, ${Math.min(concurrency, tasks.length)} at a time` : '';
  console.log(
    `Running ${tasks.length} task(s) × ${trials} trial(s) with ${variants.map((variant) => bold(variantName(variant))).join(', ')}${atOnce}.\n`,
  );
  const output = await runBench({
    config,
    tasks,
    variants,
    trials,
    concurrency,
    gradeConcurrency,
    timeoutSec,
    ...(tasksFile.suite ? { suite: tasksFile.suite } : {}),
    ...(values.resume ? { resume: values.resume } : {}),
    ...(values['run-id'] ? { runId: values['run-id'] } : {}),
    keepSandboxes: values['keep-sandboxes'] ?? false,
    includeDiffs: values['include-diffs'] ?? false,
    // One progress line: with tasks side by side it would flicker between them.
    onStart: ({ task, variant, trial, done, total }) =>
      tty &&
      concurrency === 1 &&
      process.stdout.write(
        dim(
          `[${done + 1}/${total}] ${task.id}${trial > 1 ? ` #${trial}` : ''}${variants.length > 1 ? ` · ${variant}` : ''}…\r`,
        ),
      ),
    onTrial: (record, position) =>
      console.log(
        `${tty ? '\u001b[2K' : ''}${line(record, position)}${variants.length > 1 ? dim(` · ${record.variant}`) : ''}`,
      ),
  });
  let comparison: ReturnType<typeof compare> | undefined;
  const notices: string[] = [];
  if (values.compare) {
    const baseRecords = readRecords(values.compare);
    notices.push(
      ...assertComparable(
        values.compare,
        baseRecords,
        output.jsonlPath,
        output.records,
        allowChanges,
      ),
    );
    const effectiveSplit =
      requestedSplit ??
      (hasHoldoutTasks(baseRecords) && hasHoldoutTasks(output.records) ? 'holdout' : 'all');
    if (effectiveSplit !== 'all') {
      notices.push(
        `Comparison evaluated on ${effectiveSplit} split only (pass --split all for all tasks).`,
      );
    }
    comparison = compare(
      filterBySplit(baseRecords, effectiveSplit),
      filterBySplit(output.records, effectiveSplit),
    );
  }
  const reportPath = output.jsonlPath.replace(/\.jsonl$/, '.md');
  const htmlPath = output.jsonlPath.replace(/\.jsonl$/, '.html');
  const reportNotice = notices.length > 0 ? { notices } : undefined;
  fs.writeFileSync(
    reportPath,
    runReport(`Run ${output.runId}`, output.records, comparison, reportNotice),
  );
  fs.writeFileSync(
    htmlPath,
    htmlReport(`Run ${output.runId}`, output.records, comparison, {
      diffs: diffResolver(path.dirname(output.jsonlPath)),
      ...reportNotice,
    }),
  );
  console.log('');
  const byVariant = splitByVariant(output.records);
  const [baseline] = byVariant.values();
  let belowMinimum = false;
  for (const [name, records] of byVariant) {
    const summary = summarize(records);
    const who = byVariant.size > 1 ? `${name}: ` : '';
    console.log(
      `${who}${bold(pct(summary.passRate))} passed (${summary.passed}/${summary.trials}; 95% CI ${pct(summary.interval.low)}–${pct(summary.interval.high)}), ${usd(summary.costUsd)}${summary.costEstimated ? ' (estimated)' : ''} total.`,
    );
    if (byVariant.size > 1 && records !== baseline)
      console.log(`  ${compare(baseline as TrialRecord[], records).verdict}`);
    if (minPassRate !== undefined && summary.passRate < minPassRate) belowMinimum = true;
  }
  if (comparison) console.log(comparison.verdict);
  console.log(
    `${dim('results')} ${path.relative(process.cwd(), output.jsonlPath)}\n${dim('report ')} ${path.relative(process.cwd(), reportPath)}, ${path.relative(process.cwd(), htmlPath)}`,
  );
  if (belowMinimum) process.exitCode = 1;
}

async function cmdCompare(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      'fail-on-regression': { type: 'boolean' },
      'allow-changes': { type: 'string' },
      split: { type: 'string' },
    },
  });
  const [basePath, nextPath] = positionals;
  if (!basePath)
    throw new UsageError(
      'Usage: hindsight compare <base.jsonl> <next.jsonl>, or compare <variants-run.jsonl>',
    );
  const allowChanges = parseAllowChanges(values['allow-changes']);
  const requestedSplit = parseSplit(values.split);
  const pairs: Array<[string, TrialRecord[], TrialRecord[]]> = [];
  if (nextPath) {
    const baseRecords = readRecords(basePath);
    const nextRecords = readRecords(nextPath);
    const notices = assertComparable(basePath, baseRecords, nextPath, nextRecords, allowChanges);
    for (const notice of notices) console.log(yellow(`Note: ${notice}`));
    pairs.push(['', baseRecords, nextRecords]);
  } else {
    // One run with several variants: each against the first.
    const byVariant = splitByVariant(readRecords(basePath));
    if (byVariant.size < 2)
      throw new UsageError(`${basePath} has one variant: give a second run to compare it with.`);
    const [first, ...rest] = [...byVariant.entries()];
    const [baseName, base] = first as [string, TrialRecord[]];
    for (const [name, records] of rest) pairs.push([`${name} vs ${baseName}`, base, records]);
  }
  for (const [title, rawBase, rawNext] of pairs) {
    const effectiveSplit =
      requestedSplit ?? (hasHoldoutTasks(rawBase) && hasHoldoutTasks(rawNext) ? 'holdout' : 'all');
    const base = filterBySplit(rawBase, effectiveSplit);
    const next = filterBySplit(rawNext, effectiveSplit);
    const comparison = compare(base, next);
    const suffix = effectiveSplit !== 'all' ? ` (${effectiveSplit} split)` : '';
    if (title || suffix) console.log(`\n${bold(`${title || 'Comparison'}${suffix}`)}`);
    console.log(compareSection(comparison).join('\n'));
    if (values['fail-on-regression'] && comparison.significant && comparison.direction === 'worse')
      process.exitCode = 1;
  }
}

async function cmdReport(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      compare: { type: 'string' },
      'allow-changes': { type: 'string' },
      out: { type: 'string' },
      html: { type: 'boolean' },
    },
  });
  const runPath = positionals[0];
  if (!runPath)
    throw new UsageError(
      'Usage: hindsight report <run.jsonl> [--html] [--compare base.jsonl] [--out file]',
    );
  const allowChanges = parseAllowChanges(values['allow-changes']);
  const records = readRecords(runPath);
  const notices: string[] = [];
  let comparison: ReturnType<typeof compare> | undefined;
  if (values.compare) {
    const baseRecords = readRecords(values.compare);
    notices.push(...assertComparable(values.compare, baseRecords, runPath, records, allowChanges));
    const effectiveSplit =
      hasHoldoutTasks(baseRecords) && hasHoldoutTasks(records) ? 'holdout' : 'all';
    if (effectiveSplit !== 'all') {
      notices.push('Comparison evaluated on holdout split only.');
    }
    comparison = compare(
      filterBySplit(baseRecords, effectiveSplit),
      filterBySplit(records, effectiveSplit),
    );
  }
  const title = `Run ${path.basename(runPath, '.jsonl')}`;
  const html = values.html || values.out?.endsWith('.html');
  const reportNotice = notices.length > 0 ? { notices } : undefined;
  const text = html
    ? htmlReport(title, records, comparison, {
        diffs: diffResolver(path.dirname(runPath)),
        ...reportNotice,
      })
    : runReport(title, records, comparison, reportNotice);
  if (values.out) {
    fs.writeFileSync(values.out, text);
    console.log(`${green('wrote')} ${values.out}`);
  } else process.stdout.write(text);
}

async function cmdSandbox(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { config: { type: 'string' }, rules: { type: 'string' } },
  });
  const id = positionals[0];
  if (!id) throw new UsageError('Usage: hindsight sandbox <task-id> [--rules AGENTS.md]');
  const config = await loadConfig(values.config ? { configPath: values.config } : {});
  const [task] = selectTasks(loadTasks(config.tasksPath), { ids: [id] });
  if (!task) throw new UsageError(`No task ${id}.`);
  const sandbox = await createSandbox({
    config,
    task,
    rulesPath: values.rules ? path.resolve(values.rules) : null,
  });
  sandbox.keep();
  console.log(sandbox.dir);
}

/**
 * Ctrl-C (or a CI cancel) stops the agent too: commands run in their own process group, so the
 * signal wouldn't reach them, and an agent with full permissions would keep working unwatched.
 * Results already written stay; the unfinished attempt's sandbox is removed.
 */
export function installSignalHandlers(): void {
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    process.once(signal, () => {
      killRunningProcesses();
      removeLiveContainers();
      removeLiveSandboxes();
      console.error(red(`\nStopped (${signal}): the agent was killed and its sandbox removed.`));
      process.exit(code);
    });
  }
}

const COMMANDS: Record<string, (args: string[]) => Promise<void>> = {
  init: cmdInit,
  task: cmdTask,
  validate: cmdValidate,
  run: cmdRun,
  compare: cmdCompare,
  report: cmdReport,
  sandbox: cmdSandbox,
};

export async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  if (!command || command === '-h' || command === '--help' || command === 'help') {
    process.stdout.write(HELP);
    return;
  }
  if (command === '-v' || command === '--version') {
    console.log(VERSION);
    return;
  }
  const handler = COMMANDS[command];
  if (!handler) {
    console.error(`Unknown command "${command}".\n`);
    process.stdout.write(HELP);
    process.exitCode = 2;
    return;
  }
  try {
    await handler(args);
  } catch (error) {
    const known = [
      UsageError,
      ConfigError,
      TasksError,
      SetupError,
      VariantsError,
      ResultsError,
    ].some((type) => error instanceof type);
    const code = (error as { code?: string }).code;
    if (
      known ||
      code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ||
      code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE'
    ) {
      console.error(red((error as Error).message));
      process.exitCode = 2;
      return;
    }
    throw error;
  }
}
