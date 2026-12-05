# AGENTS.md

hindsight-bench benchmarks coding agents on a repository's own history: a past fix becomes a task, the agent starts from the code before the fix, and the tests that shipped with the fix grade it. TypeScript, ESM, Node ≥ 20.12, macOS and Linux. User docs: [README.md](README.md). Roadmap and design decisions: [PLAN.md](PLAN.md); read it before starting a feature from the roadmap.

## Done means

Every change ends with all of these true:

1. `npm run check` passes (typecheck, Biome, every test). Run `npm run format` first; Biome owns formatting.
2. `npm run build` passes and `node dist/cli.js --help` lists anything you added.
3. Each behaviour you changed has a test that fails without your change. For a bug, show the test going red on the old code before you fix it.
4. User-visible changes are in [README.md](README.md) and under the unreleased heading of [CHANGELOG.md](CHANGELOG.md); a new CLI option is also in `HELP` in `src/cli/main.ts`.
5. You changed `TaskSchema` or `VariantSchema`: run `UPDATE_SCHEMA=1 npx vitest run test/schema.test.ts` and commit the regenerated `schema/*.schema.json`.

## How a trial flows

`run.ts` drives task × variant × trial, in that loop order, so the variants of one task run under the same conditions:

```text
sandbox/   createSandbox: preFix files via a throwaway index, fresh git repo, one baseline commit, deps cloned or installed
runners/   the agent edits the sandbox; returns duration, usage, transcript
grade/     hidden tests from the fix copied in, protected files restored, checks run in order; first failure = failureMode
results/   one JSONL line per trial, appended at once, plus a manifest
report/    summary.ts (stats, compare), markdown.ts, html.ts
```

`validate.ts` is `runBench` with the `noop` runner (must fail) and the `gold` runner (the real fix, must pass). `tasks/` holds the task schema, `task add`, `task suggest`, `lintTask` (spoiler and missing-contract warnings) and `draftPrompt`, which never shows the drafting agent the fix's code or file list. `action/` is the GitHub Action: `action.yml` maps inputs to `HB_*` variables and `run.sh` holds the logic, which `test/action.test.ts` runs against a fake `gh`; keep it `shellcheck`-clean. A new input goes in `action.yml`, `run.sh` and the README's input list.

## Integrity invariants

The benchmark is worth exactly as much as its isolation. Keep each of these true, and add a test when you touch one:

- **No future.** A sandbox holds the files of `preFix` and one commit: no history, remote, refs or objects from the fix. `test/bench.test.ts` checks the agent can't `git cat-file` the fix.
- **Hidden tests go in after the agent.** They are written over the sandbox once the runner returns, whatever the agent did to them, and any edit is reported in `tamperedTests`.
- **Prepared files are baseline.** Dependencies, `copy` files and the rules file are excluded or committed before the agent starts, so `changedFiles` lists only the agent's own work.
- **Sandbox git is machine-independent.** `initBaseline` sets the sandbox's own hooks path, excludes file, autocrlf and fsmonitor; the user's global git config never decides a result. Every commit the tool makes passes `--no-verify`.
- **Results survive a crash.** Each record is appended as soon as its trial ends. Ctrl-C reaches `killRunningProcesses`, `removeLiveContainers` and `removeLiveSandboxes` through the CLI's signal handlers: commands run in their own process group, so nothing else stops an agent, and killing a `docker run` client leaves its container running.
- **Containers get nothing from the host.** With `sandbox.container`, a check sees the sandbox, its own `env` and `CI`, and no network unless configured; never the host's environment. `test/container.test.ts` (skipped without Docker) checks it.
- **Local and private.** The tool makes no network calls of its own; the agent CLIs it starts are the only traffic. Records keep file names, line counts and the failing check's clipped output; transcripts, and diffs with `--include-diffs`, are written beside them. Any text an agent, a check or an error produced goes through `redactSecrets` (`src/util/redact.ts`) before it's written; `test/privacy.test.ts` checks no secret reaches the results folder.

## Conventions

- **Messages read as plain English and say what to do next**: `Which agent? --runner …`, `A task with id "x" already exists. Pass --id to name this one.` A mistake the user can fix throws `UsageError`, `ConfigError`, `TasksError`, `SetupError` or `VariantsError`. `main()` prints those in red and exits 2; anything else is a bug and crashes loudly.
- **Exit codes** are part of the interface for CI: 0 success; 1 a broken task in `validate`, a pass rate below `--min-pass-rate` or a significant regression with `--fail-on-regression`; 2 a usage or config error; 130/143 interrupted.
- **Shell commands** come from the user's config and run through `execShell`; their path placeholders are expanded through `shellQuote`. Agent CLIs and git run through `execFile` / `spawnSync` with argument arrays, never a shell string.
- **Optional properties** are spread in only when set (`...(model ? { model } : {})`), so records and manifests carry no `undefined` keys.
- Imports use the `.js` suffix (NodeNext). `noUncheckedIndexedAccess` is on: narrow array reads instead of asserting where you can.
- Comments explain *why* and the non-obvious contract, in the same plain voice as the README. Exported functions and types whose behaviour the signature doesn't make obvious get JSDoc: `dist/index.d.ts` is the library's documentation.
- Dependencies stay minimal (`zod`, `jiti`). Statistics are in-house in `src/stats/` with tests against known values.
- `src/index.ts` is the public API: export what users need, and keep its names stable.

## Tests

Tests build real git repositories (`test/helpers.ts`: `makeRepo`, `jsSlugRepo`) and grade real fixes; prefer that to mocks. A fake agent is a Node script registered as a `command` runner (`agentScript`). The Python end-to-end test is skipped without `pytest`; set `HINDSIGHT_TEST_PYTHON` to the interpreter that has it. Go tests need `go` on `PATH`. CI runs Node 20, 22 and 24 on Ubuntu and macOS.

Clean up every temp folder and sandbox a test makes, through the `cleanups` list each test file keeps. A test that changes `process.env` (e.g. `GIT_CONFIG_GLOBAL`) restores it the same way.

## Recipes

**A new check placeholder.** Add it to `listFor` in `src/grade/placeholders.ts`, to `PlaceholderValues`, to the `run` doc comment in `src/config/schema.ts`, and to the README's placeholder list. Path lists skip the check when empty; keep that true.

**A new built-in runner.** Add a `Runner` in `src/runners/index.ts` (`detect` returns its version for the manifest) and register it in `BUILT_IN_RUNNERS`. Parse its output defensively in `src/runners/usage.ts`, test the parser against a recorded sample, and report uncached input tokens, as `Usage` defines them. Add a row to the README's runner table.

**A new failure mode set by the grader.** Add it to `BUILT_IN_FAILURE_MODES` and to the README; reports and summaries pick it up from the records.

## Commits

Conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`), one logical change each, body saying what changed for users. Commit only when asked.
