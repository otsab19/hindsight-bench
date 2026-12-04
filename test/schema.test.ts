import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TasksFileSchema } from '../src/tasks/schema.js';
import { VERSION } from '../src/version.js';

const root = path.resolve(import.meta.dirname, '..');
const schemaPath = path.join(root, 'schema', 'tasks.schema.json');

function generated(): string {
  const schema = z.toJSONSchema(TasksFileSchema, { io: 'input' });
  return `${JSON.stringify({ ...schema, title: 'hindsight-bench tasks file' }, null, 2)}\n`;
}

describe('published files', () => {
  it('schema/tasks.schema.json matches the task schema (UPDATE_SCHEMA=1 rewrites it)', () => {
    if (process.env.UPDATE_SCHEMA === '1') fs.writeFileSync(schemaPath, generated());
    expect(fs.readFileSync(schemaPath, 'utf8')).toBe(generated());
  });

  it('VERSION matches package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(VERSION).toBe(pkg.version);
  });
});
