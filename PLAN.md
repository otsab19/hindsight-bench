# hindsight-bench: plan

> **Benchmark coding agents on your own repository's history.** Every bug you already fixed becomes a task: the agent gets the code from just before the fix, and is graded by the tests that shipped with the fix.

Status (2026-12-05): built and tested, not published. Milestones 0.1–0.4 are done, and so is 0.6 (checks in Docker). From 0.5, the HTML report, the GitHub Action and the demo repo are done. What's left is listed under [section 14](#14-milestones). It extracts and generalises a working in-repo prototype: 7 files, ~1,150 lines, 15 tasks from a private multi-brand Next.js app.

---

## 1. Why this exists

Public benchmarks (SWE-bench and its variants) tell you how an agent does on **someone else's** Python repos. They can't tell you:

- how an agent does on **your** codebase, conventions and test setup;
- whether **your rules file** (`AGENTS.md` / `CLAUDE.md` / `.cursorrules`) actually lowers the failure rate, or only feels like it does;
- which **model or agent** is worth paying for on your work: pass rate, cost per solved task, time;
- where agents **break** in your repo: compile errors, lint, wrong fix, collateral damage. That shows which modules to refactor or document.

Your git history already holds the ground truth: a commit that fixed a bug, plus the regression test that proves it. hindsight-bench turns that into a repeatable, tamper-resistant benchmark that runs locally and never uploads your code.

**One-line pitch (README, npm, portfolio):** _"SWE-bench for your own repo: replay real past fixes, grade agents with the tests that shipped with them, and measure whether your AGENTS.md actually helps."_

## 2. What the prototype already proves

| Piece         | Prototype behaviour                                                                                                   | Keep as-is?                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Task source   | Hand-picked fix commits: `preFixSha`, `fixSha`, `hiddenTestFiles`, a spoiler-free prompt                              | Keep; add authoring help (section 7)      |
| Isolation     | `git archive <preFixSha>` into a temp dir, then a fresh `git init`: no future history to peek at                      | Keep, it's the core idea                  |
| Anti-cheating | After the agent finishes, hidden tests are copied in from `fixSha`, overwriting any edits the agent made to them      | Keep; add tamper detection                |
| Grading       | typecheck → lint changed files → hidden tests → optional regression tests; first failure decides the failure mode     | Make it a configurable pipeline           |
| Validation    | `noop` must FAIL and `gold` (the real fix) must PASS for every task                                                   | Keep, as a first-class `validate` command |
| Runners       | Claude Code (`claude -p --output-format json`), Codex (`codex exec --json`), gold, noop                               | Generalise to adapters                    |
| Metrics       | pass/fail, failure mode, duration, tokens, cost, written as JSONL then Markdown; compare two runs (FIXED / REGRESSED) | Keep; add statistics and an HTML report   |

**Tied to the origin repo (to generalise):**

- the `DESIGN=design-N` loop (it becomes a generic matrix);
- the `npm run typecheck`, ESLint and Jest commands (they become configured checks);
- the macOS-only `cp -cR` for `node_modules`;
- copying `.env.local`;
- a prompt that mentions "designs";
- the gold runner's skip list (`docs/`, `e2e/`).

## 3. Goals and non-goals

**Goals (v1)**

1. Any git repo, any language: checks are shell commands; JavaScript/TypeScript gets presets.
2. One command per job: `init`, `task add`, `validate`, `run`, `compare`, `report`.
3. Results you can trust: deterministic grading, tamper detection, repeated trials, confidence intervals.
4. Agent-agnostic: built-in adapters plus a `command` adapter for anything with a CLI.
5. Local and private by default: no telemetry, no uploads, and reports leave out code unless asked.
6. Good enough to show: polished README, an HTML report, a demo repo, CI, docs site.

**Non-goals (v1)**

- A hosted leaderboard or SaaS.
- Building tasks from repos without tests (no LLM-as-judge grading in v1).
- Running agents inside its own LLM loop. It **calls** existing agent CLIs; it isn't one.

## 4. Core concepts

```
 Task ──► Sandbox ──► Runner (agent) ──► Grader (check pipeline) ──► Result ──► Store (JSONL) ──► Report / Compare
  ▲                                                                                   │
  └────────────── task add / validate (noop must fail, gold must pass) ◄──────────────┘
```

- **Task**: one historical fix: `preFix` (start state), `fix` (ground truth), `hiddenTests`, `prompt`, `category`, optional `matrix`, `regressionTests`, `timeoutSec`.
- **Sandbox**: an isolated working copy at `preFix` with no future history, dependencies ready, and the rules file overlaid if a variant asks for it.
- **Runner**: an adapter that runs an agent in the sandbox and returns `{ durationMs, timedOut, error, usage }`. Built in: `claude-code`, `codex`, `aider`, `gemini-cli`, `command`, plus `gold` and `noop` for validation.
- **Check**: a named shell step with a `failureMode`, `timeout`, optional `matrix`, and placeholders (`{changedFiles}`, `{hiddenTests}`).
- **Grader**: runs the checks in order after overlaying the hidden tests. The first failure sets the failure mode.
- **Variant**: what differs between runs being compared: runner, model, rules file, prompt template, flags.
- **Run**: tasks × variants × trials, stored as JSONL with an environment manifest.

### Failure taxonomy (stable, used in reports)

`pass` · `runner_timeout` · `runner_error` · `no_changes` · `tampered_tests` · `setup` · then any check's mode: by default `compile`, `lint`, `hidden_test_fail`, `regression`.

## 5. Configuration

`hindsight.config.ts` (or `.json` / `.mjs`), validated with zod and type-safe through `defineConfig`:

```ts
import { defineConfig, presets } from 'hindsight-bench';

export default defineConfig({
  tasks: './bench/tasks.json',
  results: './bench/results', // git-ignored by `init`
  sandbox: {
    deps: 'clone', // clone | install | none: clone = reflink/CoW copy of node_modules
    copy: ['.env.test'], // extra untracked files the tests need
    rulesFile: 'AGENTS.md', // overlaid when a variant sets one
  },
  prompt: {
    template: './bench/prompt.md', // {{title}}, {{prompt}}, {{rulesFile}}
  },
  checks: [
    presets.typescript.typecheck({ command: 'npm run typecheck', failureMode: 'compile' }),
    presets.eslint({ maxWarnings: 0, only: 'changed' }),
    {
      name: 'hidden-tests',
      run: 'npx jest --runInBand {hiddenTests}',
      failureMode: 'hidden_test_fail',
      matrix: { DESIGN: ['design-1', 'design-2', 'design-3'] }, // the prototype's design loop, generalised
    },
    {
      name: 'regression',
      run: 'npx jest --runInBand {regressionTests}',
      failureMode: 'regression',
      optional: true,
    },
  ],
  gold: { ignore: ['docs/**', 'e2e/**', 'AGENTS.md'] },
});
```

Presets: `typescript`, `eslint`, `jest`, `vitest`, `pytest`, `go-test`, `cargo-test`. A preset is only a check with sensible defaults, so it's easy to read and override.

## 6. CLI

```bash
npx hindsight-bench init                       # writes config, prompt template, .gitignore entry
hindsight task add <fixSha> [--tests a,b]      # drafts a task from a commit (section 7)
hindsight validate [--tasks …]                 # noop must fail, gold must pass; flags flaky tasks
hindsight run --runner claude-code --model sonnet --rules AGENTS.md --trials 3 [--tasks …] [--concurrency 2]
hindsight run --variants bench/variants.json   # several variants in one run, the same tasks and order
hindsight compare results/a.jsonl results/b.jsonl   # deltas, flips, significance
hindsight report results/a.jsonl --html        # static HTML report (no server)
hindsight sandbox <taskId> --keep              # open a task's sandbox to try it by hand
```

Exit codes are meaningful for CI: non-zero when the pass rate falls below `--min-pass-rate` or a compare shows a significant regression.

## 7. Task authoring (what makes it usable beyond one repo)

Writing tasks by hand was the slow part of the prototype. `task add` should do most of it:

1. **Start from a commit:** `hindsight task add <fixSha>`. The parent becomes `preFix`. Test files changed in the commit (matched by test-file globs from the config) are proposed as `hiddenTests`.
2. **Draft the prompt from the commit message and issue/PR text** (optional, `--draft-prompt`, using the user's own agent CLI). It's reviewed by the user, and a "spoiler check" warns when the prompt names the fix's new files or symbols.
3. **Validate straight away:** noop must fail, gold must pass, each 3× to catch flaky tests. Failing tasks aren't saved.
4. **Mine candidates:** `hindsight task suggest --since 6.months` lists fix-like commits ("fix", "bug", issue links) that touch both source and tests, ranked by size and how cleanly they'd isolate.

Task schema (JSON, versioned, `$schema` provided for editor help):

```json
{
  "id": "invite-refusal-shows-reason",
  "category": "server-error-handling",
  "title": "Show the refusal reason instead of a server error",
  "preFix": "a1b2c3d",
  "fix": "e4f5a6b",
  "hiddenTests": ["src/components/InviteDialog.test.tsx"],
  "regressionTests": [],
  "matrix": { "THEME": ["light"] },
  "prompt": "Inviting someone who is already invited shows a generic server error …",
  "timeoutSec": 300,
  "tags": ["react", "server-actions"]
}
```

## 8. Isolation, integrity and portability

| Concern                               | Approach                                                                                                                                                                                                  |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent sees the future fix             | `git archive` export plus a fresh repo; no remote and no refs. Also strip `.git` files and submodule links.                                                                                               |
| Agent edits the hidden tests          | Overlay after the run (as the prototype does), **and** record whether the agent touched those paths (`tampered_tests` is reported, never silently fixed).                                                 |
| Agent edits test config to skip tests | Optional `protect` globs (`jest.config.*`, `package.json#scripts.test`) restored from `preFix` before grading; any change is reported.                                                                    |
| Dependencies                          | `clone`: reflink copy (`cp -c` on macOS APFS, `cp --reflink=auto` on Linux), falling back to a plain copy. `install`: `npm ci` / `pnpm i --frozen-lockfile` at `preFix`, cached by lockfile hash. `none`. |
| Network and machine safety            | v1: a documented warning (agents run with full permissions). Done: `sandbox.container` runs checks and the install in Docker (mounted workspace, network off by default, CPU and memory limits, no host environment); the agent goes in a container through its runner command.                        |
| Flaky tests                           | `validate` runs gold 3×; tasks that pass only sometimes are marked `flaky` and left out unless `--include-flaky`.                                                                                         |
| Reproducibility                       | Each run records the git SHAs, the config hash, the rules file hash, runner and model versions, Node and OS, and the tool's version.                                                                      |

## 9. Runners (agent adapters)

```ts
export interface Runner {
  name: string;
  detect(): Promise<{ available: boolean; version?: string }>;
  run(ctx: {
    cwd: string;
    prompt: string;
    model?: string;
    timeoutMs: number;
    env: Record<string, string>;
    budgetUsd?: number;
    signal: AbortSignal;
  }): Promise<{
    durationMs: number;
    timedOut: boolean;
    error?: string;
    usage: {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      costUsd?: number;
    };
    transcriptPath?: string; // saved for failure triage, never sent anywhere
  }>;
}
```

- **v1 adapters:** `claude-code` (ported), `codex` (ported), `aider`, `gemini-cli`, and a generic `command` (`"my-agent --prompt-file {promptFile}"`, with a usage parser for JSON lines).
- **Cost:** taken from the CLI's own cost when it reports one, else estimated from a price table (`--prices prices.json`), and marked _estimated_ in reports.
- **Concurrency:** each sandbox is independent. `--concurrency N` caps tasks, and so agents, running at once; a task's variants and trials run in order. A per-runner limit wasn't needed: N is the cap on every provider.

## 10. Results, statistics and reports

**Stored per trial (JSONL):**

- task, variant and trial;
- `passed` and `failureMode`;
- time for each check;
- duration, tokens and cost;
- files changed, diff size, and how much they overlap the gold fix's files (a "scope creep" signal);
- whether the hidden tests were tampered with;
- the transcript path.

**Summaries:**

- pass rate with a Wilson 95% interval; `pass@k` and `pass^k` when there are several trials;
- cost per solved task and median time;
- failure modes overall and per category.

**Comparing two variants:**

- per-task flips (FIXED / REGRESSED);
- an exact McNemar test on paired results;
- bootstrap intervals for the pass-rate change and the cost change;
- a plain-English verdict, e.g. _"AGENTS.md v2: +13 pts pass rate (95% CI +4..+22), 0.7× cost per solved task; significant."_

**Report formats:**

- terminal summary;
- Markdown (for PR comments);
- **a self-contained HTML report**: one file with inline charts, a pass-rate table per task × variant, failure-mode bars, cost vs pass rate, and a click-through to each failure's check output and diff.

**CI:** a GitHub Action (`hindsight-bench/action`) that runs a small task subset when `AGENTS.md` (or chosen paths) change. It posts the comparison as a PR comment and fails on a significant regression.

## 11. Privacy and safety

- No telemetry. No network calls except the agent CLIs the user runs.
- Results contain code only when asked (`--include-diffs`). Check output is cut to size, and anything matching secret patterns is redacted before it's written.
- The README says plainly that agents run with full permissions inside the sandbox, recommends the Docker mode on shared machines, and keeps `--dangerously-skip-permissions`-style flags inside adapters, documented.
- Public examples come from a **synthetic demo repo**, never from a private or client project.

## 12. Technical choices

| Area        | Choice                                                                                                             | Why                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| Language    | TypeScript, ESM, Node ≥ 20                                                                                         | Same as most agent tooling; typed config |
| Packaging   | One npm package `hindsight-bench` with a `hindsight` bin and a library API (`defineConfig`, `runBench`, `Runner`)  | Simple to install and use as a library   |
| CLI         | `citty` or `commander`, `@clack/prompts` for `init`                                                                | Small, good UX                           |
| Processes   | `execa` with timeouts and kill-tree                                                                                | Reliable cleanup of agent processes      |
| Validation  | `zod`, with JSON Schema generated for `tasks.json`                                                                 | Clear errors and editor autocomplete     |
| Stats       | Small in-house module (Wilson, McNemar, bootstrap) with tests                                                      | No heavy dependency; shows the thinking  |
| HTML report | One file: Preact plus a small chart library, built at publish time, data inlined                                   | Opens anywhere; easy to attach to a PR   |
| Tooling     | `tsup` build, `vitest` tests, `biome` lint and format, `changesets` releases, GitHub Actions CI on macOS and Linux | Standard, fast                           |
| Docs        | Starlight (Astro) on GitHub Pages, with a live sample report                                                       | Doubles as the portfolio page            |

## 13. Repository layout

```text
hindsight-bench/
├── src/
│   ├── cli/                 # commands: init, task, validate, run, compare, report, sandbox
│   ├── config/              # defineConfig, zod schemas, presets/
│   ├── tasks/               # schema, loader, authoring (add/suggest), spoiler check
│   ├── sandbox/             # git export, deps strategies (clone/install/none), Docker checks
│   ├── runners/             # claude-code, codex, aider, gemini-cli, command, gold, noop
│   ├── grade/               # pipeline, hidden-test overlay, tamper detection, matrix
│   ├── results/             # JSONL store, environment manifest
│   ├── stats/               # wilson, mcnemar, bootstrap, pass@k
│   └── report/              # terminal, markdown, html/ (preact app)
├── examples/
│   └── demo-repo/           # tiny TS app whose git history has ~8 real bug fixes, plus their tests
├── action/                  # GitHub Action
├── docs/                    # Starlight site
├── test/                    # unit tests + e2e: validates and benchmarks the demo repo using gold/noop
├── PLAN.md  README.md  LICENSE (MIT)  CONTRIBUTING.md  CHANGELOG.md
```

The **demo repo** makes this a showcase. It's a small but real TypeScript project, built commit by commit with deliberate, realistic bugs (an off-by-one in pagination, a race in a debounced search, timezone date grouping, a missing auth check, a missing cleanup in an event listener…), each fixed with a test. CI runs `validate` on it (noop fails, gold passes) on every PR. That's an end-to-end test of the tool, and anyone can try it in two minutes.

## 14. Milestones

| Version            | Scope                                                                                                                                                  | Done when                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| **0.1: Port**      | The prototype as a package: config file, checks pipeline with matrix, the claude-code, codex, gold and noop runners, JSONL, Markdown report, compare   | The origin repo's 15 tasks run through the package with the same results as the prototype |
| **0.2: Generic**   | Deps strategies with Linux reflink, `protect` globs, flaky detection in `validate` (the JS, Python and Go presets and tamper detection moved into 0.1) | The demo repo and one Python sample repo both validate in CI on macOS and Linux           |
| **0.3: Authoring** | `task add`, `task suggest`, spoiler check, JSON Schema                                                                                                 | A new task from a commit in under 2 minutes                                               |
| **0.4: Trust**     | Trials, `pass@k`, Wilson and McNemar, bootstrap, variants file, cost estimation                                                                        | Compare prints significance and a plain-English verdict                                   |
| **0.5: Show**      | HTML report, docs site with a live sample report, GitHub Action, README demo GIF                                                                       | A public demo of report and docs; the Action comments on a sample PR                      |
| **0.6: Isolation** | Docker sandbox mode, network policy, resource limits                                                                                                   | Docker runs the demo suite with the network off                                           |
| **1.0**            | Stable config and task schema, aider and gemini-cli adapters, docs complete, semantic versioning                                                       | Two outside repos use it without code changes                                             |

**Where it stands (2026-12-05).** Done: 0.1–0.4 in full, plus 0.5's HTML report (with category breakdown, filter chips, click-through links, inline diffs and theme toggle), GitHub Action (`action/`, tested against a fake `gh`), docs site with a live sample report (`docs/` + Pages workflow) and README terminal visual. 0.6 is done: `sandbox.container`, with CI validating the demo in `node:22-alpine` with the network off. The demo repo (`examples/demo/create.mjs`, validated in CI) and `pass^k` consistency metric are done too, as are `--concurrency`, `--include-diffs`, secret redaction, a bootstrap interval for the cost change, and `task add --draft-prompt`. Still open:

- 0.1's "done when": run the origin repo's 15 tasks through the package and match the prototype (section 15; needs the private repo).
- 0.5: enable GitHub Pages on `otsab19/hindsight-bench` to publish `docs/`, and run the Action on a sample PR.
- 1.0: aider and gemini-cli adapters (the `command` runner covers them meanwhile; adapters need recorded output from the real CLIs, which aren't installed here), then a schema freeze.
- Publishing: npm, a tagged release, and the portfolio case study in section 16 (needs real runs on a real repository).

## 15. Moving the origin project onto the package

1. Add `hindsight-bench` as a devDependency. Move `benchmarks/tasks.json` to the new schema (rename `preFixSha` → `preFix`, `designs` → `matrix.DESIGN`). That's a small script in `0.1`.
2. Write `hindsight.config.ts` that reproduces today's pipeline (the typecheck, ESLint, Jest × DESIGN matrix shown in section 5).
3. Run `validate`, then one baseline run with each runner, and compare against the prototype's JSONL. Results must match before deleting `benchmarks/lib`.
4. Keep the origin repo's tasks **private**. They describe a client's product and stay in that repo.

## 16. Portfolio checklist

- [x] README opens with the problem in one sentence, then a terminal visual: `validate` → `run` → HTML report.
- [x] A "How it works" diagram (section 4) and an "Anti-cheating" table; those are what reviewers ask about.
- [ ] A **case study** in the docs, anonymised: "15 real bugs from a production Next.js app: what changed when the AGENTS.md rules were tightened". It covers pass rate, cost per solved task, and the failure modes that moved. Numbers come only from real runs.
- [x] A live sample report and docs site (`docs/` + `.github/workflows/pages.yml`, ready for GitHub Pages).
- [x] Badges: CI (macOS and Linux), license, Node, live sample report.
- [ ] Clean history: conventional commits, changesets, tagged releases.
- [ ] A short write-up (blog or LinkedIn): "Your AGENTS.md is a hypothesis. Test it."

## 17. Risks and open questions

| Risk                                              | Mitigation                                                                                                                                                                  |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overlap with SWE-bench and its harnesses          | Position on _your own repo plus rules-file experiments_ and a local-first workflow; link to SWE-bench as the public counterpart.                                            |
| Tasks leak the answer through the prompt          | Spoiler check plus a review step; the docs give a prompt-writing guide with examples.                                                                                       |
| Hidden tests tied to the fix's new internal names | `validate` passes, but the prompt must name the public contract. The authoring guide covers this; a lint warns when hidden tests import paths that don't exist at `preFix`. |
| Agent CLIs change their output format             | Parse defensively, test adapters against recorded outputs, and expose `detect()` versions in the run manifest.                                                              |
| Cost of running many trials                       | `--tasks`, `--limit` and `--max-budget-usd`; reports show cost per solved task to guide the number of trials.                                                               |
| Name collision                                    | `hindsight-bench` is free on npm (checked 2026-12-04); `rewindbench` and `replaybench` are also free. Check GitHub and npm again before publishing.                         |

**Decisions (2026-12-04):**

1. **Name:** `hindsight-bench`, with the CLI command `hindsight`.
2. **Scope:** one npm package until 0.5 (the HTML report and docs); split into a monorepo only if the report or the Action needs separate releases.
3. **License:** MIT. It's the simplest and the norm for JS developer tools, and makes adoption easiest. Apache-2.0's patent grant matters mostly for corporate contributors, which isn't the goal here.
4. **Languages:** all three from the first release: **JS/TS** (tsc, eslint, jest, vitest, node:test), **Python** (pytest, ruff) and **Go** (go vet, go test). Presets for each, an end-to-end test for each in CI.
