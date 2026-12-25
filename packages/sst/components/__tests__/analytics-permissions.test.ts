import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  databaseArns,
  tableArns,
  workgroupArn,
} from '../analytics-permissions';

describe('analytics permissions', () => {
  it('names the one workgroup and database', () => {
    expect(workgroupArn({ workgroup: 'wg' })).toBe(
      'arn:aws:athena:*:*:workgroup/wg',
    );
    expect(databaseArns({ database: 'db' })).toEqual([
      'arn:aws:glue:*:*:catalog',
      'arn:aws:glue:*:*:database/default',
      'arn:aws:glue:*:*:database/db',
    ]);
    expect(tableArns({ database: 'db' })).toEqual([
      'arn:aws:glue:*:*:catalog',
      'arn:aws:glue:*:*:database/db',
      'arn:aws:glue:*:*:table/db/*',
    ]);
  });

  it('leaves no component granting an action on every resource', () => {
    const dir = path.resolve(__dirname, '..');
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const source = fs.readFileSync(path.join(dir, file), 'utf8');
      expect([file, /resources: \[\s*['"]\*['"]/.test(source)]).toEqual([
        file,
        false,
      ]);
    }
  });
});
