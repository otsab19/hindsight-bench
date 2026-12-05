import { z } from 'zod';

export const SuiteSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
});

export type Suite = z.output<typeof SuiteSchema>;

export const TaskSchema = z.object({
  id: z.string().regex(/^[\w.-]+$/, 'letters, digits, dot, dash and underscore only'),
  title: z.string().min(1),
  category: z.string().default('uncategorized'),
  preFix: z
    .string()
    .min(4)
    .describe("The commit the agent starts from (usually the fix commit's parent)."),
  fix: z
    .string()
    .min(4)
    .describe('The real fix: its tests grade the agent, its other files are the gold answer.'),
  hiddenTests: z
    .array(z.string().min(1))
    .min(1)
    .describe('Test files from the fix commit, copied in after the agent finishes.'),
  hiddenTestOverrides: z
    .record(z.string().min(1), z.string().min(1))
    .optional()
    .describe(
      'Local test files (relative to the tasks file) copied over the sandbox after hiddenTests, to loosen or strengthen a test without rewriting history.',
    ),
  regressionTests: z
    .array(z.string().min(1))
    .default([])
    .describe('Existing tests that must keep passing.'),
  matrix: z
    .record(z.string(), z.array(z.string()).min(1))
    .optional()
    .describe('Values for the matrix of checks that have one (e.g. { "DESIGN": ["a"] }).'),
  prompt: z
    .string()
    .min(1)
    .describe('What the agent is told: the problem and the public contract, never the fix.'),
  timeoutSec: z.number().positive().optional().describe("The agent's time limit for this task."),
  split: z
    .enum(['dev', 'holdout'])
    .optional()
    .describe('Use dev to tune prompts/rules and holdout to report unbiased comparisons.'),
  tags: z.array(z.string()).default([]),
  flaky: z
    .boolean()
    .default(false)
    .describe('Set by `hindsight validate --mark-flaky`; flaky tasks are skipped by `run`.'),
});

export const TasksFileSchema = z.object({
  $schema: z.string().optional(),
  version: z.literal(1).default(1),
  suite: SuiteSchema.optional().describe(
    'Name and version of this task set; recorded in manifests so compare refuses mixed suites.',
  ),
  tasks: z.array(TaskSchema),
});

export type Task = z.output<typeof TaskSchema>;
export type TaskInput = z.input<typeof TaskSchema>;

/**
 * Tasks written for the in-repo prototype (`preFixSha`, `fixSha`, `hiddenTestFiles`,
 * `regressionTestFiles`, `designs`) read as tasks of this schema.
 */
export function fromLegacyTask(raw: Record<string, unknown>): Record<string, unknown> {
  if (!('preFixSha' in raw) && !('hiddenTestFiles' in raw)) return raw;
  const { preFixSha, fixSha, hiddenTestFiles, regressionTestFiles, designs, ...rest } = raw;
  return {
    ...rest,
    preFix: preFixSha,
    fix: fixSha,
    hiddenTests: hiddenTestFiles,
    ...(regressionTestFiles ? { regressionTests: regressionTestFiles } : {}),
    ...(Array.isArray(designs) ? { matrix: { DESIGN: designs } } : {}),
  };
}
