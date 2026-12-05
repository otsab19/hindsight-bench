# Contributing to hindsight-bench

Thanks for helping make `hindsight-bench` better.

## Local setup

Requires Node ≥ 20.12.

```bash
npm install
npm run check   # typecheck, Biome lint/format check, and all tests
npm run build   # builds dist/cli.js and dist/index.js
```

End-to-end tests create real temporary git repositories and grade real fixes in JS/TS, Python and Go:

- Python tests run when `pytest` is available (set `HINDSIGHT_TEST_PYTHON` to choose a specific interpreter).
- Go tests run when `go` is on `PATH`.
- Docker container tests (`test/container.test.ts`) run when Docker is running and skip otherwise.

## Before opening a pull request

1. Run `npm run format` (Biome owns formatting) and make sure `npm run check` and `npm run build` pass cleanly.
2. Add a test for every behaviour you change. For bug fixes, write a test that reproduces the bug first.
3. Preserve the isolation and privacy invariants documented in [AGENTS.md](AGENTS.md):
   - No future git history in sandboxes.
   - Hidden tests overlaid after the agent exits, never before.
   - Secret redaction on every agent/check/error output written to disk.
   - Zero network calls made by the tool itself.
4. Update [README.md](README.md) and [CHANGELOG.md](CHANGELOG.md) for user-visible changes. If you modify `TaskSchema` or `VariantSchema`, regenerate schemas with:

```bash
UPDATE_SCHEMA=1 npx vitest run test/schema.test.ts
```

5. Keep commits focused and use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`).
