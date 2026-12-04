import type { ResolvedConfig } from '../config/load.js';
import type { Task } from '../tasks/schema.js';

export interface Usage {
  /** Input tokens not read from the cache. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
}

export const NO_USAGE: Usage = {
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  costUsd: null,
};

export interface RunnerContext {
  config: ResolvedConfig;
  task: Task;
  /** The sandbox the agent works in. */
  cwd: string;
  prompt: string;
  model?: string;
  timeoutMs: number;
  maxBudgetUsd?: number;
  /** Extra arguments for the agent CLI. */
  extraArgs: string[];
}

export interface RunnerResult {
  runner: string;
  model: string;
  durationMs: number;
  timedOut: boolean;
  /** Set when the agent itself failed (crashed, refused to start, exited with an error). */
  error: string | null;
  usage: Usage;
  /** The agent's own output, kept for looking into failures. */
  transcript?: string;
}

export interface Runner {
  name: string;
  /** Whether the agent is installed (and its version, for the run's record). */
  detect(): Promise<{ available: boolean; version?: string }>;
  run(context: RunnerContext): Promise<RunnerResult>;
}
