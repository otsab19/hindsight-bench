# Changelog

## 0.1.0 (unreleased)

First release: the in-repo prototype as a package.

- `hindsight init`: a starter config for JS/TS, Python or Go projects.
- `hindsight task add <fix-commit>`: a task from a fix commit (hidden tests found by name).
- `hindsight validate`: unchanged code must fail, the real fix must pass; `--repeat` finds flaky tasks.
- `hindsight run`: Claude Code, Codex, any command-line agent, gold and noop; trials; rules-file variants.
- Grading: a pipeline of shell checks with placeholders and a matrix; hidden tests copied in after the
  agent; protected files restored; edited hidden tests reported (`onTamper: warn | fail`).
- Results as JSONL with a run manifest; Markdown reports; `compare` with an exact McNemar test.
- Presets for tsc, ESLint, Jest, Vitest, node:test, pytest, Ruff, compileall, go build, go vet, go test.
- Reads the prototype's task format (`preFixSha`, `fixSha`, `hiddenTestFiles`, `designs`).
- `hindsight task suggest`: past fix commits that change tests and code, smallest first.
- Prompt checks in `validate` and `task add --prompt`: spoilers, missing contracts, the TODO placeholder.
- `run --variants <file>`: several variants on the same tasks in one run; reports and `compare` per variant.
- Paired-bootstrap 95% intervals for the pass-rate change and the cost per solved task; changes are
  measured on shared tasks only.
- Config `prices`: cost estimated from tokens for agents that don't report it, marked as estimated.
- A self-contained HTML report (`run` writes it; `report --html`).
- Ctrl-C stops the agent and removes its sandbox.
- Sandboxes keep `export-ignore` paths and files committed despite `.gitignore`, and ignore global git hooks,
  excludes and line-ending settings. A merge commit can be a task's fix.
- A demo repository (`node examples/demo/create.mjs <dir>`): six realistic bugs with their fixes and tests.
- Secrets are redacted from check output, check commands, transcripts and error messages before they're
  written: secret-named environment values and common key formats.
- `run --include-diffs`: save each agent's change as a `.diff` beside its transcript.
- `run --concurrency n` and `validate --concurrency n`: tasks side by side; a task's variants and trials
  still run in order.
- A GitHub Action (`action/`): runs the tasks with the base branch's rules file and the pull request's,
  comments the comparison on the PR, and fails on a significant regression.
- `run --results-dir <dir>`: write results somewhere other than the config's results folder.
- `sandbox.container`: checks and the install run in a throwaway Docker container, with no network,
  CPU and memory limits, and none of your environment variables; the manifest records the image id.
- `task add --draft-prompt`: an agent drafts the prompt from the commit message and the hidden tests, in an
  empty folder; the draft is checked for spoilers.
- `pass^k` (`passAllK`) consistency metric alongside `pass@k` in summaries, Markdown and HTML reports.
- Upgraded self-contained HTML report: light/dark toggle, variant summary table, pass-rate breakdown by
  category, click-through from failing tasks to their failure details, filter chips by failure mode and
  variant, and syntax-tinted inline diffs when `--include-diffs` was used.
- Static docs site and live interactive sample report in `docs/`, with a GitHub Pages deploy workflow
  and a terminal demo SVG in the README.
- Bug fixes: create parent directories for nested `sandbox.rulesFile` paths (e.g.
  `.github/copilot-instructions.md`), avoid `NaN` SVG coordinates when all variants report `$0` cost,
  and report missing result files or bad runner setup cleanly with exit code 2.
- Run fingerprinting and comparability: every attempt records `taskHash`, `timeoutSec`, and `checksEnv`,
  manifests record `suite` (`{ name, version }`) and prompts, and `compare` refuses incomparable runs
  unless `--allow-changes` is passed (shown as a banner at the top of Markdown and HTML reports).
- `run --resume <run.jsonl>`: finish an interrupted run without repeating completed attempts, refusing
  if any task fingerprint, suite version, rules file, or concurrency setting drifted.
- `run --grade-concurrency <n>` (default 1): serialize grading while running agents in parallel with
  `--concurrency`, preventing parallel check suites from timing each other out.
- Test presets and `hindsight init` pin `TZ=UTC` and `LANG=en_US.UTF-8` so host locale doesn't affect
  results.
- Per-task `hiddenTestOverrides` to loosen or strengthen hidden tests without rewriting git history.
- `hindsight task lint`: warns on over-strict hidden tests (`exact-text`, including strict `undefined`
  checks), post-failure prompt edits (`--since <run.jsonl>`), and rules files naming fix-only
  identifiers (`--rules <file>`).
- Per-task `split: "dev" | "holdout"` (reports show both splits apart; `compare` judges on `holdout` by
  default, with `--split all` to override) and `task suggest --since-last-run`.
