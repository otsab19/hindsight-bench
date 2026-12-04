import fs from 'node:fs';
import path from 'node:path';
import { createJiti } from 'jiti';
import { z } from 'zod';
import { type Config, ConfigSchema } from './schema.js';

export const CONFIG_FILES = [
  'hindsight.config.ts',
  'hindsight.config.mts',
  'hindsight.config.mjs',
  'hindsight.config.js',
  'hindsight.config.json',
];

export interface ResolvedConfig extends Config {
  configPath: string;
  /** Absolute paths. */
  repoDir: string;
  tasksPath: string;
  resultsDir: string;
  promptTemplatePath: string | null;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function findConfig(startDir: string): string | null {
  for (const name of CONFIG_FILES) {
    const candidate = path.join(startDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function readConfigFile(configPath: string): Promise<unknown> {
  if (configPath.endsWith('.json')) return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
  return jiti.import(configPath, { default: true });
}

/** Load, check and resolve a config (paths become absolute, relative to the config file). */
export async function loadConfig(
  options: { configPath?: string; cwd?: string } = {},
): Promise<ResolvedConfig> {
  const cwd = options.cwd ?? process.cwd();
  const configPath = options.configPath ? path.resolve(cwd, options.configPath) : findConfig(cwd);
  if (!configPath || !fs.existsSync(configPath)) {
    throw new ConfigError(
      options.configPath
        ? `No config at ${options.configPath}.`
        : `No hindsight config in ${cwd}. Run \`hindsight init\` to create one.`,
    );
  }
  const raw = await readConfigFile(configPath);
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(
      `${path.basename(configPath)} is not valid:\n${z.prettifyError(parsed.error)}`,
    );
  }
  return resolveConfig(parsed.data, configPath);
}

export function resolveConfig(config: Config, configPath: string): ResolvedConfig {
  const configDir = path.dirname(configPath);
  const repoDir = path.resolve(configDir, config.repo);
  return {
    ...config,
    configPath,
    repoDir,
    tasksPath: path.resolve(configDir, config.tasks),
    resultsDir: path.resolve(configDir, config.results),
    promptTemplatePath: config.prompt.template
      ? path.resolve(configDir, config.prompt.template)
      : null,
  };
}
