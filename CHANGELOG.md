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
