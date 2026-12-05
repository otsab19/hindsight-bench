# hindsight-bench

[![CI](https://github.com/otsab19/hindsight-bench/actions/workflows/ci.yml/badge.svg)](https://github.com/otsab19/hindsight-bench/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node >= 20.12](https://img.shields.io/badge/node-%3E%3D20.12-brightgreen.svg)](package.json)
[![Live sample report](https://img.shields.io/badge/demo-live%20HTML%20report-2563eb.svg)](https://otsab19.github.io/hindsight-bench/sample-report.html)

**Benchmark coding agents on your own repository's history.** Every bug you already fixed becomes a task: the agent gets the code from just before the fix, and is graded by the tests that shipped with the fix.

Use it to answer questions public benchmarks can't:

- How often does Claude Code or Codex actually fix bugs **in this codebase**, and at what cost per fix?
- Did tightening `AGENTS.md` (or `CLAUDE.md`, `.cursorrules`) **lower the failure rate**, or does it only feel that way?
- Where do agents break here: compile errors, lint, the wrong fix, or collateral damage?

It runs locally, works with JS/TS, Python and Go, and never uploads your code.

![hindsight-bench terminal demo](docs/demo-terminal.svg)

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
   JSONL results ──► Markdown + HTML report ──► compare runs (flips + significance)
```

> **[Docs](https://otsab19.github.io/hindsight-bench/)** · **[Live sample HTML report](https://otsab19.github.io/hindsight-bench/sample-report.html)** · **[Roadmap](PLAN.md)**

## Quick start

```bash
npx hindsight-bench init                         # starter config for JS/TS, Python or Go
npx hindsight-bench task suggest                 # past fixes that changed tests and code, smallest first
npx hindsight-bench task add <fix-commit>        # a task from a commit that fixed a bug, with its test
#   …edit the task's prompt in bench/tasks.json: describe the problem, not the fix
npx hindsight-bench validate                     # unchanged code must FAIL, the real fix must PASS
npx hindsight-bench run --runner claude-code --model sonnet --trials 3
npx hindsight-bench run --runner claude-code --model sonnet --trials 3 \
  --rules AGENTS.v2.md --compare bench/results/<baseline>.jsonl
```

`run` prints a line per attempt and writes `bench/results/<run>.jsonl` (one record per attempt), a Markdown report for PR comments and a self-contained HTML report next to it. `--compare` adds which tasks flipped (fixed / regressed), the pass-rate change and the cost change with 95% intervals, and an exact McNemar test, so you know whether a difference is real or noise.

Ctrl-C stops the agent too, and removes the unfinished attempt's sandbox; finished attempts are already in the JSONL.

`--concurrency 3` runs three tasks at once (and so at most three agents); one task's variants and trials still run one after another, under the same conditions. Grading stays serialized by default (`--grade-concurrency 1`) so parallel test suites don't starve each other into check timeouts that look like agent failures. Pass `--resume bench/results/<run>.jsonl` to finish an interrupted run without repeating completed attempts — it refuses if any task, prompt, rules file, or check setting changed.

### Try it on the demo

The repository ships a script that builds a small project whose history holds six realistic bugs (a cent lost to floating point, an off-by-one page, a debounce that fires every time, events on the wrong day, a missing ownership check, a leaked listener), each fixed with a test:

```bash
node examples/demo/create.mjs /tmp/hindsight-demo
cd /tmp/hindsight-demo
npx hindsight-bench validate                        # 6 ok
npx hindsight-bench run --runner claude-code        # then open bench/results/<run>.html
npx hindsight-bench run --variants bench/variants.json --trials 3   # AGENTS.md vs stricter rules
```

## How a task is graded

1. **Sandbox.** The files of `preFix` go into a fresh folder (through a throwaway git index, so nothing marked `export-ignore` is dropped), plus one baseline commit. There is no history, so the agent can't `git log` its way to the answer. Dependencies are cloned in (copy-on-write on APFS and btrfs/XFS) or installed. The variant's rules file goes in if it sets one. The sandbox's git ignores your global hooks, ignore file and line-ending settings, so results don't depend on the machine.
2. **Agent.** The runner starts the agent in the sandbox with the task's prompt. Time, tokens and cost are recorded.
3. **Hidden tests.** The fix commit's tests are copied in _after_ the agent finishes, overwriting anything it did to them. Edits to them are reported (`onTamper: 'fail'` fails the attempt). Files in `protect` (test config, scripts) are put back as they were.
4. **Checks.** Your pipeline runs in order; the first failure decides the failure mode (`compile`, `lint`, `hidden_test_fail`, `regression`, or your own). The agent's own errors are `runner_timeout`, `runner_error` and `no_changes`.

Before trusting a task, `validate` proves it is fair: with nothing changed it must fail, and with the real fix (the `gold` runner) it must pass. `--repeat 3` catches flaky tests. It also checks the prompt: a warning when it names something only the fix adds (a spoiler), or when the hidden tests use something only the fix adds that the prompt doesn't name (an impossible task).

### Anti-cheating & isolation

| Concern | How hindsight-bench handles it |
| --- | --- |
| **Agent reads git history** | Sandbox is built from `preFix` via a throwaway index + fresh `git init`: no future objects, refs, or remotes. |
| **Agent edits hidden tests** | Hidden tests are copied in from `fix` _after_ the agent exits; edits are reported in `tamperedTests` (and fail with `onTamper: 'fail'`). |
| **Agent weakens test config** | Paths in `sandbox.protect` (`jest.config.*`, `vitest.config.*`…) are restored from `preFix` before checks run. |
| **Machine-specific git & locale** | Sandboxes override hooks, excludes, `autocrlf` and `fsmonitor`; test presets pin `TZ=UTC` and `LANG=en_US.UTF-8` so host locale can't fail date tests. |
| **Comparing apples to oranges** | Every attempt records a `taskHash` (prompt, commits, hidden tests, overrides, checks, env) and `timeoutSec`; `compare` refuses mismatched runs unless `--allow-changes` is passed (and flags it at the top of the report). |
| **Untrusted code execution** | `sandbox.container` runs checks and installs in a throwaway Docker container with network off, CPU/memory limits, and zero host env vars. |
| **Secret leakage** | Zero telemetry; secret env values and common key/token formats are redacted before writing check output, transcripts or diffs. |

## What the results hold

Everything stays on your machine: the tool makes no network calls of its own, so the agent CLIs it starts are the only traffic. A record holds file names, line counts, timings, usage, and the output of the check that failed (cut to 8,000 characters). The agent's output goes to a transcript beside it. Code is saved only with `run --include-diffs`, which writes each agent's change as a `.diff` (taken before the hidden tests go in) and shows it in a collapsible diff viewer inside the HTML report's failure cards.

Multi-trial runs (`--trials 3`) report both **`pass@k`** (probability at least one of _k_ attempts passes) and **`pass^k`** (probability all _k_ attempts pass — reliability rather than best-of-_k_ luck). The self-contained HTML report includes pass-rate bars with 95% Wilson intervals, a variant summary table, cost-vs-pass-rate scatter, failure-mode and category breakdowns, click-through links from failing tasks to their check output, filter chips, and a light/dark toggle.

Check output, check commands, transcripts, diffs and error messages are redacted before they're written. The values of secret-named environment variables (`*_TOKEN`, `*_API_KEY`, `*PASSWORD*`…) and common key formats become `[REDACTED]`. The formats covered are GitHub, GitLab, Anthropic, OpenAI, AWS, Stripe, Slack, Google, npm, JWTs, private keys, credentials in URLs and auth headers, and `NAME=value` where the name ends in a secret word. Redaction is a safety net, not a guarantee: look at results before you publish them.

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
  // USD per million tokens by --model, for agents that report tokens but not cost (Codex).
  prices: { 'gpt-5-codex': { input: 1.25, output: 10, cacheRead: 0.125 } },
});
```

Prices are yours to keep current; costs estimated from them are marked _estimated_ in reports.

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
  "suite": { "name": "core", "version": "1.0" },
  "tasks": [
    {
      "id": "cents-rounding",
      "title": "Prices lose a cent",
      "category": "numeric",
      "split": "holdout",
      "preFix": "a1b2c3d",
      "fix": "e4f5a6b",
      "hiddenTests": ["tests/test_money.py"],
      "hiddenTestOverrides": { "tests/test_money.py": "overrides/test_money.py" },
      "prompt": "cents(\"0.29\") returns 28; it must return 29."
    }
  ]
}
```

**Writing a good prompt.** Describe the problem the way a teammate would report it, and name the public API involved. Never describe the fix. If the hidden tests import something the fix added, the prompt must name that contract, or the task is impossible rather than hard. `validate` and `hindsight task lint` warn about spoilers, missing contracts, and over-strict hidden tests (`exact-text`, e.g. asserting exact log prose or strict `undefined` not stated in the prompt — loosen those with `hiddenTestOverrides` without rewriting git history).

`task add <fix> --draft-prompt` has an agent draft the prompt (`--runner`, default `claude-code`; `--model`). It works in an empty folder and sees the commit message, the hidden tests and the names the tests need, never the fix's code. The draft is checked for spoilers like any prompt; read it before you validate.

`task suggest` lists main-line commits that look like fixes (`fix`, `bug`, `closes #12`…) and change both test files and code, smallest first: small, focused fixes make the fairest tasks. `--since 6.months`, `--since-last-run` (commits newer than your last run), `--limit`, and `--any-message` for commits whose message doesn't say "fix".

### Measuring a rules change honestly

It is surprisingly easy to fool yourself when tuning `AGENTS.md`:

- **Freeze the suite.** Set `suite: { name, version }` in `bench/tasks.json`. Every trial records `taskHash`, `timeoutSec`, and `checksEnv`, and `compare` refuses to compare runs where any of those drifted (pass `--allow-changes` only when you mean to, and the report marks the override at the top).
- **Never merge partial re-runs.** Use `run --resume <run.jsonl>` to finish an interrupted run; it verifies every fingerprint matches first. If you edit a prompt or rules file, start a fresh run.
- **Don't feed hidden-test details back into prompts.** Run `hindsight task lint --since <baseline.jsonl>` to catch prompts edited after a failure with words lifted from the fix or tests.
- **Tune on `dev`, report on `holdout`.** Mark tasks `"split": "dev"` or `"split": "holdout"`. Reports show both splits apart, and `compare` judges rules changes on `holdout` only by default (`--split all` overrides). Run `hindsight task lint --rules AGENTS.md` to catch rules that mention identifiers only a task's fix adds.
- **Run 3+ trials and keep grading serial.** Single attempts are noisy; `--trials 3` gives `pass@k`, `pass^k`, and tighter intervals. Keep `--grade-concurrency 1` while running agents concurrently so test suites don't time out competing for CPU.

## Comparing variants

A variant is what differs between runs: agent, model, rules file, extra arguments. Compare two separate runs with `--compare` or `compare a.jsonl b.jsonl`, or run several variants together so they share the same tasks, order and conditions:

```json
[
  { "name": "baseline", "runner": "claude-code", "model": "sonnet" },
  { "name": "rules v2", "runner": "claude-code", "model": "sonnet", "rules": "AGENTS.v2.md" },
  { "name": "codex", "runner": "codex" }
]
```

```bash
npx hindsight-bench run --variants bench/variants.json --trials 3
npx hindsight-bench compare bench/results/<run>.jsonl   # each variant against the first
```

The first variant is the baseline. Rules paths are relative to the variants file. For completion in your editor, map the file to `node_modules/hindsight-bench/schema/variants.schema.json` in its JSON schema settings.

**Reading a comparison.** _Significant_ is an exact McNemar test on the tasks that flipped (solved in one variant, not the other). The intervals on the pass-rate change and on the cost per solved task (a ratio, next ÷ base) are paired bootstraps over tasks; the cost interval is left out when too few tasks were solved to resample. They answer slightly different questions and can disagree near the line; with few tasks, add tasks rather than trials.

## In CI: test a rules change on every pull request

The GitHub Action runs your tasks twice in one run, once with the base branch's `AGENTS.md` and once with the pull request's. It writes the comparison to the job summary and to one PR comment, updated on each push. The job fails when the new rules are significantly worse. The results, transcripts and HTML report are uploaded as an artifact.

```yaml
name: Rules check
on:
  pull_request:
    paths: [AGENTS.md]
permissions:
  contents: read
  pull-requests: write # the comment
jobs:
  bench:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci # whatever your checks need
      - run: npm install -g @anthropic-ai/claude-code
      - uses: otsab19/hindsight-bench/action@main # pin a release tag once there is one
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        with:
          runner: claude-code
          model: sonnet
          limit: 10 # a subset keeps it quick and cheap
          trials: 2
          concurrency: 2
```

Inputs: `runner` (required), `model`, `rules` (default `AGENTS.md`, the same file as the config's `sandbox.rulesFile`), `tasks`, `limit`, `trials`, `concurrency`, `config`, `base-ref`, `comment`, `fail-on-regression`, and `cli` (default: `npx hindsight-bench` at the action's version; `npx hindsight` uses your devDependency). Outputs: `skipped`, `regression`, `report`, `html`, `results-dir`.

Use `pull_request`, never `pull_request_target`: the agent runs the pull request's code with full permissions and your API key. Pull requests from forks get no secrets, and a read-only token, so they still get the job summary but no comment.

Without the Action, `run --min-pass-rate 0.6` and `compare --fail-on-regression` give CI the same exit codes.

## Runners

| Runner        | Agent                                    | Usage recorded                                     |
| ------------- | ---------------------------------------- | -------------------------------------------------- |
| `claude-code` | `claude -p --output-format json`         | tokens, cache, cost                                |
| `codex`       | `codex exec --json --full-auto`          | tokens (cost from `prices`)                        |
| `<your name>` | any command from `runners` in the config | optional (`usage: 'claude-json' \| 'codex-jsonl'`) |
| `gold`        | applies the real fix                     | —                                                  |
| `noop`        | changes nothing                          | —                                                  |

Agents run with full permissions inside the sandbox. Run them on a machine where that's acceptable, and put the checks in a container (below).

### Checks in a container

The code an agent writes runs when your checks do. `sandbox.container` runs every check, and `deps.install`, in a throwaway Docker container:

```js
sandbox: {
  container: { image: 'node:22-bookworm', cpus: 2, memory: '4g' }, // network: 'none' by default
  deps: { strategy: 'install', install: 'npm ci' },
},
```

- The network is off (`network: 'none'`); the install gets one (`installNetwork: 'bridge'`).
- The container gets the check's `env`, `CI=true` and `HOME=/tmp`, and none of your environment variables, so API keys stay out.
- It runs as your user, with the sandbox mounted at its own path: paths in output match yours and nothing it writes belongs to root. A check that times out, or Ctrl-C, removes its container.
- Install dependencies in it (`strategy: 'install'`): a `node_modules` cloned from macOS holds the wrong native binaries for Linux.
- Without a network, checks can't clash on ports, so `--concurrency` is safe. The run manifest records the image id.

The agent itself still runs on your machine, with its own CLI and login. To contain it too, make its runner a `docker run` with an image that has the agent installed. For example (Claude Code refuses to skip permissions as root, hence `--user`):

```js
runners: {
  'claude-in-docker': {
    command:
      'docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e ANTHROPIC_API_KEY -v "$PWD:$PWD" -w "$PWD" ' +
      'my-agent-image claude -p "$(cat {promptFile})" --output-format json --dangerously-skip-permissions',
    usage: 'claude-json',
  },
},
```

## Commands

```text
init                      starter config, tasks file and .gitignore rule
task suggest              past fixes that would make good tasks (--since, --since-last-run, --limit, --any-message)
task add <fix-commit>     a task from a fix commit (--tests, --id, --title, --category, --prompt, --draft-prompt)
task lint                 check prompts, over-strict tests, post-failure edits (--since) and rules leaks (--rules)
validate                  noop must fail, gold must pass; prompt warnings (--repeat n, --mark-flaky, --concurrency n)
run --runner <name>       --model --rules --trials --concurrency --grade-concurrency --tasks --limit --timeout-sec
                          --max-budget-usd --arg (extra agent args) --resume <run.jsonl> --compare <base.jsonl>
                          --allow-changes --split --min-pass-rate (CI) --keep-sandboxes --include-diffs --results-dir
run --variants <file>     several variants on the same tasks, in one run
compare <base> <next>     flips, deltas, significance (--fail-on-regression, --allow-changes, --split); or one variants run
report <run.jsonl>        Markdown report, or --html (--compare, --allow-changes, --out)
sandbox <task-id>         make a task's sandbox and keep it, to try it by hand
```

Exit codes: 0 success; 1 a broken task, a pass rate under `--min-pass-rate`, or a significant regression with `--fail-on-regression`; 2 a usage, config or comparability error; 130 interrupted.

There's also a library API: `runBench`, `validateTasks`, `gradeSandbox`, `compare`, `checkComparability`, `summarize`, `runReport`, `htmlReport`, `passAtK`, `passAllK`, `suggestTasks`, `lintTask`, `lintPromptDrift`, `lintRulesFile`, `taskFingerprint`, `loadTasksFile`, `draftPrompt`, `loadVariants`, `redactSecrets`, `DEFAULT_CHECK_ENV`, `presets` and `defineConfig`.

## How this differs from SWE-bench

SWE-bench measures agents on popular open-source Python repositories, with a shared leaderboard. hindsight-bench measures them on **your** repository: your conventions, your test setup, your rules file, and changes you are about to make. It is the local, private complement. Use SWE-bench to choose a model in general, and hindsight-bench to choose one, and tune its instructions, for your codebase.

## Development

```bash
npm install
npm run check      # typecheck, lint, tests
npm run build
```

The end-to-end tests build real git repositories with a bug and its fix in JS, Python (needs `pytest`; set `HINDSIGHT_TEST_PYTHON` to pick the interpreter) and Go, then validate and grade them. Contributors and coding agents: see [AGENTS.md](AGENTS.md).

## License

MIT
