# hindsight-bench

**Benchmark coding agents on your own repository's history.** Every bug you already fixed becomes a task: the agent gets the code from just before the fix, and is graded by the tests that shipped with the fix.

Use it to answer questions public benchmarks can't:

- How often does Claude Code or Codex actually fix bugs **in this codebase**, and at what cost per fix?
- Did tightening `AGENTS.md` (or `CLAUDE.md`, `.cursorrules`) **lower the failure rate**, or does it only feel that way?
- Where do agents break here: compile errors, lint, the wrong fix, or collateral damage?

It runs locally, works with JS/TS, Python and Go, and never uploads your code.

```text
 your git history ──► task: code before the fix + the fix's tests (hidden)
                         │
                         ▼
      isolated sandbox (no future history) ──► agent (Claude Code, Codex, any CLI)
                         │
                         ▼
   hidden tests copied in ──► your checks: typecheck → lint → hidden tests → regression
                         │
                         ▼
        JSONL results ──► Markdown report ──► compare runs (flips + significance)
```

> Status: 0.1 (pre-release). The design and roadmap are in [PLAN.md](PLAN.md).

## Quick start

```bash
npx hindsight-bench init                         # starter config for JS/TS, Python or Go
npx hindsight-bench task add <fix-commit>        # a task from a commit that fixed a bug, with its test
#   …edit the task's prompt in bench/tasks.json: describe the problem, not the fix
npx hindsight-bench validate                     # unchanged code must FAIL, the real fix must PASS
npx hindsight-bench run --runner claude-code --model sonnet --trials 3
npx hindsight-bench run --runner claude-code --model sonnet --trials 3 \
  --rules AGENTS.v2.md --compare bench/results/<baseline>.jsonl
```

`run` prints a line per attempt and writes `bench/results/<run>.jsonl` (one record per attempt) and a Markdown report next to it. `--compare` adds which tasks flipped (fixed / regressed), the pass-rate and cost changes, and an exact McNemar test, so you know whether a difference is real or noise.

## How a task is graded

1. **Sandbox.** `git archive <preFix>` into a fresh folder, plus one baseline commit. There is no history, so the agent can't `git log` its way to the answer. Dependencies are cloned in (copy-on-write on APFS and btrfs/XFS) or installed. The variant's rules file goes in if it sets one.
2. **Agent.** The runner starts the agent in the sandbox with the task's prompt. Time, tokens and cost are recorded.
3. **Hidden tests.** The fix commit's tests are copied in _after_ the agent finishes, overwriting anything it did to them. Edits to them are reported (`onTamper: 'fail'` fails the attempt). Files in `protect` (test config, scripts) are put back as they were.
4. **Checks.** Your pipeline runs in order; the first failure decides the failure mode (`compile`, `lint`, `hidden_test_fail`, `regression`, or your own). The agent's own errors are `runner_timeout`, `runner_error` and `no_changes`.

Before trusting a task, `validate` proves it is fair: with nothing changed it must fail, and with the real fix (the `gold` runner) it must pass. `--repeat 3` catches flaky tests.

## Configuration

`hindsight.config.mjs` (or `.ts`, `.js`, `.json`):

```js
import { defineConfig, presets } from 'hindsight-bench';

export default defineConfig({
  tasks: 'bench/tasks.json',
  results: 'bench/results',
  sandbox: {
    deps: { strategy: 'clone', paths: ['node_modules'] }, // clone | install | none
    copy: ['.env.test'], // untracked files the tests need
    rulesFile: 'AGENTS.md', // what --rules replaces
    protect: ['jest.config.ts'], // restored before grading
  },
  checks: [
    presets.typescript({ command: 'npm run typecheck' }),
    presets.eslint(),
    { ...presets.jest(), matrix: { THEME: ['light', 'dark'] } }, // run once per value
    presets.jest({ tests: 'regression' }),
  ],
  gold: { ignore: ['docs/', 'CHANGELOG.md'] },
  runners: {
    // Any agent with a CLI: {promptFile}, {prompt} and {model} are filled in.
    aider: { command: 'aider --yes --message-file {promptFile}' },
  },
});
```

A check is a shell command with placeholders, expanded to shell-quoted paths: `{hiddenTests}`, `{regressionTests}`, `{changedFiles}`, their folders `{hiddenTestDirs}`, `{regressionTestDirs}`, `{changedDirs}`, and `{taskId}`. A check whose path placeholder has nothing to list is skipped (nothing to lint, no regression tests).

### Presets

| JS / TS                                                    | Python                                | Go                               |
| ---------------------------------------------------------- | ------------------------------------- | -------------------------------- |
| `typescript()` `eslint()` `jest()` `vitest()` `nodeTest()` | `pythonCompile()` `ruff()` `pytest()` | `goBuild()` `goVet()` `goTest()` |

Test presets take `{ tests: 'regression' }`, `args`, `matrix` and `timeoutSec`. A preset is only an object: spread it and change what you need.

### Tasks

```json
{
  "$schema": "https://unpkg.com/hindsight-bench/schema/tasks.schema.json",
  "version": 1,
  "tasks": [
    {
      "id": "cents-rounding",
      "title": "Prices lose a cent",
      "category": "numeric",
      "preFix": "a1b2c3d",
      "fix": "e4f5a6b",
      "hiddenTests": ["tests/test_money.py"],
      "prompt": "cents(\"0.29\") returns 28; it must return 29."
    }
  ]
}
```

**Writing a good prompt.** Describe the problem the way a teammate would report it, and name the public API involved. Never describe the fix. If the hidden tests import something the fix added, the prompt must name that contract, or the task is impossible rather than hard.

## Runners

| Runner        | Agent                                    | Usage recorded                                     |
| ------------- | ---------------------------------------- | -------------------------------------------------- |
| `claude-code` | `claude -p --output-format json`         | tokens, cache, cost                                |
| `codex`       | `codex exec --json --full-auto`          | tokens                                             |
| `<your name>` | any command from `runners` in the config | optional (`usage: 'claude-json' \| 'codex-jsonl'`) |
| `gold`        | applies the real fix                     | —                                                  |
| `noop`        | changes nothing                          | —                                                  |

Agents run with full permissions inside the sandbox. Run on a machine (or container) where that's acceptable. A Docker sandbox is on the [roadmap](PLAN.md#14-milestones).

## Commands

```text
init                      starter config, tasks file and .gitignore rule
task add <fix-commit>     a task from a fix commit (--tests, --id, --title, --category, --prompt)
validate                  noop must fail, gold must pass (--repeat n, --mark-flaky)
run --runner <name>       --model --rules --trials --tasks --limit --timeout-sec --max-budget-usd
                          --arg (extra agent args) --compare <base.jsonl> --min-pass-rate (CI) --keep-sandboxes
compare <base> <next>     flips, deltas, significance (--fail-on-regression)
report <run.jsonl>        Markdown report (--compare, --out)
sandbox <task-id>         make a task's sandbox and keep it, to try it by hand
```

There's also a library API: `runBench`, `validateTasks`, `gradeSandbox`, `compare`, `summarize`, `presets` and `defineConfig`.

## How this differs from SWE-bench

SWE-bench measures agents on popular open-source Python repositories, with a shared leaderboard. hindsight-bench measures them on **your** repository: your conventions, your test setup, your rules file, and changes you are about to make. It is the local, private complement. Use SWE-bench to choose a model in general, and hindsight-bench to choose one, and tune its instructions, for your codebase.

## Development

```bash
npm install
npm run check      # typecheck, lint, tests
npm run build
```

The end-to-end tests build real git repositories with a bug and its fix in JS, Python (needs `pytest`; set `HINDSIGHT_TEST_PYTHON` to pick the interpreter) and Go, then validate and grade them.

## License

MIT
