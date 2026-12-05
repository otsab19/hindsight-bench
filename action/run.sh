#!/usr/bin/env bash
# The hindsight-bench GitHub Action. Runs the tasks twice in one run, once with the base branch's
# rules file and once with this pull request's. It compares them, writes the report to the job
# summary and to one PR comment (updated on each push), and exits 1 on a significant regression.
# Inputs arrive as HB_* environment variables; action.yml lists them.
set -euo pipefail

marker='<!-- hindsight-bench -->'
rules="${HB_RULES:-AGENTS.md}"
base="${HB_BASE_REF:-}"
work="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/hindsight-bench"
results="$work/results"
outputs="${GITHUB_OUTPUT:-/dev/null}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"

fail() {
  echo "::error::$1"
  exit 2
}

[ -n "${HB_RUNNER:-}" ] || fail "Which agent? Set the runner input: claude-code, codex or a runner from your config."
[ -n "$base" ] || fail "No base commit to compare with: run on pull_request, or set the base-ref input."

cli_command="${HB_CLI:-}"
if [ -z "$cli_command" ]; then
  # The CLI at the action's own version, so the two never drift apart.
  version=$(node -p 'require(process.argv[1]).version' "$GITHUB_ACTION_PATH/../package.json")
  cli_command="npx --yes hindsight-bench@$version"
fi
read -r -a cli <<<"$cli_command"

rm -rf "$work"
mkdir -p "$work"

# A shallow checkout may not have the base commit.
if ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  git fetch --no-tags --depth=1 origin "$base" || fail "Can't fetch the base commit $base."
fi
git show "$base:$rules" >"$work/base-rules" 2>/dev/null || : >"$work/base-rules"
if [ -f "$rules" ]; then cp "$rules" "$work/pr-rules"; else : >"$work/pr-rules"; fi

if cmp -s "$work/base-rules" "$work/pr-rules"; then
  echo "$rules is the same as on the base branch: nothing to compare."
  echo "skipped=true" >>"$outputs"
  exit 0
fi
echo "skipped=false" >>"$outputs"

HB_VARIANTS="$work/variants.json" node -e '
const variant = (name, rules) => ({
  name,
  runner: process.env.HB_RUNNER,
  ...(process.env.HB_MODEL ? { model: process.env.HB_MODEL } : {}),
  rules,
});
require("node:fs").writeFileSync(
  process.env.HB_VARIANTS,
  JSON.stringify([variant("base", "base-rules"), variant("this PR", "pr-rules")], null, 2),
);'

args=(run --variants "$work/variants.json" --run-id pr --results-dir "$results")
if [ -n "${HB_CONFIG:-}" ]; then args+=(--config "$HB_CONFIG"); fi
if [ -n "${HB_TASKS:-}" ]; then args+=(--tasks "$HB_TASKS"); fi
if [ -n "${HB_LIMIT:-}" ]; then args+=(--limit "$HB_LIMIT"); fi
if [ -n "${HB_TRIALS:-}" ]; then args+=(--trials "$HB_TRIALS"); fi
if [ -n "${HB_CONCURRENCY:-}" ]; then args+=(--concurrency "$HB_CONCURRENCY"); fi

echo "results-dir=$results" >>"$outputs"
"${cli[@]}" "${args[@]}"

set +e
"${cli[@]}" compare "$results/pr.jsonl" --fail-on-regression
status=$?
set -e
if [ "$status" -gt 1 ]; then exit "$status"; fi
regression=false
if [ "$status" -eq 1 ]; then regression=true; fi
{
  echo "report=$results/pr.md"
  echo "html=$results/pr.html"
  echo "regression=$regression"
} >>"$outputs"

# The comment: the Markdown report under a heading, cut to fit GitHub's 65,536-character limit.
comment="$work/comment.md"
{
  echo "$marker"
  echo "## hindsight-bench: \`$rules\` in this PR vs the base branch"
  tail -n +2 "$results/pr.md"
} >"$comment"
if [ "$(wc -c <"$comment")" -gt 60000 ]; then
  head -c 60000 "$comment" >"$comment.cut"
  printf '\n\n… cut to fit: the full report is in the hindsight-bench-results artifact.\n' >>"$comment.cut"
  mv "$comment.cut" "$comment"
fi
cat "$comment" >>"$summary"

if [ "${HB_COMMENT:-true}" = "true" ] && [ -n "${HB_PR_NUMBER:-}" ]; then
  issues="repos/$GITHUB_REPOSITORY/issues"
  existing=$(gh api "$issues/$HB_PR_NUMBER/comments" --paginate \
    --jq ".[] | select(.body | startswith(\"$marker\")) | .id" | tail -n 1) || existing=""
  if [ -n "$existing" ]; then
    request=(-X PATCH "$issues/comments/$existing")
  else
    request=(-X POST "$issues/$HB_PR_NUMBER/comments")
  fi
  # A pull request from a fork gets a read-only token: the report is still in the job summary.
  gh api "${request[@]}" -F "body=@$comment" >/dev/null ||
    echo "::warning::Couldn't comment on the pull request (it needs pull-requests: write). The report is in the job summary."
fi

if [ "$regression" = true ] && [ "${HB_FAIL_ON_REGRESSION:-true}" = "true" ]; then
  echo "::error::The rules in this pull request are significantly worse than the base branch's."
  exit 1
fi
