import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Variant } from './run.js';

export const VariantSchema = z.object({
  /** Shown in reports; defaults to "runner (model)". Must be unique in the file. */
  name: z.string().min(1).optional(),
  runner: z.string().min(1),
  model: z.string().min(1).optional(),
  /** A rules file to put in every sandbox (relative to the variants file). */
  rules: z.string().min(1).optional(),
  /** Extra arguments for the agent CLI. */
  args: z.array(z.string()).default([]),
  maxBudgetUsd: z.number().positive().optional(),
});

export const VariantsFileSchema = z.array(VariantSchema).min(1);

export class VariantsError extends Error {
  override name = 'VariantsError';
}

/**
 * Read a variants file: a JSON list of what to compare in one run, e.g. the same agent with two
 * rules files, or two models. Every variant gets the same tasks, in the same order.
 */
export function loadVariants(file: string): Variant[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new VariantsError(`Can't read ${file}: ${(error as Error).message}`);
  }
  const parsed = VariantsFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new VariantsError(
      `${file} is not a valid variants list:\n${z.prettifyError(parsed.error)}`,
    );
  }
  const dir = path.dirname(path.resolve(file));
  const variants: Variant[] = parsed.data.map((entry) => ({
    ...(entry.name ? { name: entry.name } : {}),
    runner: entry.runner,
    ...(entry.model ? { model: entry.model } : {}),
    rules: entry.rules ? path.resolve(dir, entry.rules) : null,
    extraArgs: entry.args,
    ...(entry.maxBudgetUsd !== undefined ? { maxBudgetUsd: entry.maxBudgetUsd } : {}),
  }));
  return variants;
}
