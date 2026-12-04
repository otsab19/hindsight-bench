import { NO_USAGE, type Usage } from './types.js';

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/** Claude Code's `--output-format json`: one JSON object with usage and total_cost_usd. */
export function parseClaudeJson(stdout: string): {
  usage: Usage;
  isError: boolean | null;
  result: string | null;
} {
  let parsed: Record<string, unknown> | null = null;
  const text = stdout.trim();
  try {
    parsed = JSON.parse(text);
  } catch {
    // Some versions print a line before the JSON: take the last line that parses.
    for (const line of text.split('\n').reverse()) {
      try {
        parsed = JSON.parse(line);
        break;
      } catch {
        // keep looking
      }
    }
  }
  if (!parsed || typeof parsed !== 'object')
    return { usage: NO_USAGE, isError: null, result: null };
  const usage = (parsed.usage ?? {}) as Record<string, unknown>;
  return {
    usage: {
      inputTokens: num(usage.input_tokens),
      outputTokens: num(usage.output_tokens),
      cacheReadTokens: num(usage.cache_read_input_tokens),
      cacheWriteTokens: num(usage.cache_creation_input_tokens),
      costUsd: num(parsed.total_cost_usd),
    },
    isError: typeof parsed.is_error === 'boolean' ? parsed.is_error : null,
    result: typeof parsed.result === 'string' ? parsed.result : null,
  };
}

/** Codex's `exec --json`: one JSON event per line, usage on some of them (summed). */
export function parseCodexJsonl(stdout: string): Usage {
  let input = 0;
  let output = 0;
  let cached = 0;
  let seen = false;
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const usage = (event.usage ?? (event.msg as Record<string, unknown> | undefined)?.usage) as
        | Record<string, unknown>
        | undefined;
      if (!usage) continue;
      seen = true;
      input += num(usage.input_tokens) ?? 0;
      output += num(usage.output_tokens) ?? 0;
      cached += num(usage.cached_input_tokens) ?? 0;
    } catch {
      // not an event
    }
  }
  // Codex counts cached tokens inside input_tokens; Claude Code doesn't. Record the uncached input,
  // as Claude Code does, so the two compare and a price estimate doesn't charge cache reads twice.
  return seen
    ? {
        inputTokens: Math.max(0, input - cached),
        outputTokens: output,
        cacheReadTokens: cached,
        cacheWriteTokens: null,
        costUsd: null,
      }
    : NO_USAGE;
}

/** USD per million tokens, for estimating cost when an agent reports tokens but not cost. */
export interface Price {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Cost from token counts and a price, or null without token counts. */
export function estimateCost(usage: Usage, price: Price): number | null {
  if (usage.inputTokens === null && usage.outputTokens === null) return null;
  const perToken = (perMillion: number | undefined) => (perMillion ?? 0) / 1_000_000;
  return (
    (usage.inputTokens ?? 0) * perToken(price.input) +
    (usage.outputTokens ?? 0) * perToken(price.output) +
    (usage.cacheReadTokens ?? 0) * perToken(price.cacheRead ?? price.input) +
    (usage.cacheWriteTokens ?? 0) * perToken(price.cacheWrite ?? price.input)
  );
}
