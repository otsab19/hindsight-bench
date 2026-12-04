import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig } from './config/load.js';
import type { Task } from './tasks/schema.js';

export const DEFAULT_PROMPT_TEMPLATE = `{{rulesLine}}Work only inside this workspace. Do not commit or push.

Task: {{title}}

{{prompt}}

When you are done, make sure the project still builds and its tests pass.
`;

/**
 * What the agent is told for a task: the config's template (or the default) with
 * {{title}}, {{prompt}}, {{taskId}} and {{rulesFile}} filled in. The default asks the agent to read
 * the rules file only when the sandbox has one.
 */
export function buildPrompt(config: ResolvedConfig, task: Task, sandboxDir: string): string {
  const template = config.promptTemplatePath
    ? fs.readFileSync(config.promptTemplatePath, 'utf8')
    : DEFAULT_PROMPT_TEMPLATE;
  const rulesFile = config.sandbox.rulesFile;
  const hasRules = fs.existsSync(path.join(sandboxDir, rulesFile));
  return template
    .replaceAll(
      '{{rulesLine}}',
      hasRules ? `Read ${rulesFile} first and follow the repository's rules.\n` : '',
    )
    .replaceAll('{{rulesFile}}', rulesFile)
    .replaceAll('{{title}}', task.title)
    .replaceAll('{{taskId}}', task.id)
    .replaceAll('{{prompt}}', task.prompt)
    .trim();
}
