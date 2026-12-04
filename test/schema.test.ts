import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TasksFileSchema } from '../src/tasks/schema.js';
import { VariantsFileSchema } from '../src/variants.js';
import { VERSION } from '../src/version.js';

const root = path.resolve(import.meta.dirname, '..');
const SCHEMAS = [
  { file: 'tasks.schema.json', schema: TasksFileSchema, title: 'hindsight-bench tasks file' },
  { file: 'variants.schema.json', schema: VariantsFileSchema, title: 'hindsight-bench variants' },
];

function generated(schema: z.ZodType, title: string): string {
  return `${JSON.stringify({ ...z.toJSONSchema(schema, { io: 'input' }), title }, null, 2)}\n`;
}

describe('published files', () => {
  it.each(SCHEMAS)(
    'schema/$file matches its zod schema (UPDATE_SCHEMA=1 rewrites it)',
    ({ file, schema, title }) => {
      const schemaPath = path.join(root, 'schema', file);
      if (process.env.UPDATE_SCHEMA === '1') fs.writeFileSync(schemaPath, generated(schema, title));
      expect(fs.readFileSync(schemaPath, 'utf8')).toBe(generated(schema, title));
    },
  );

  it('VERSION matches package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(VERSION).toBe(pkg.version);
  });
});
