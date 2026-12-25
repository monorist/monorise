import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  databaseArns,
  tableArns,
  workgroupArn,
} from '../analytics-permissions';

describe('analytics permissions', () => {
  const scope = { partition: 'aws-cn', region: 'cn-north-1', account: '123' };
  const glue = 'arn:aws-cn:glue:cn-north-1:123';

  it('names the workgroup and databases, where the stage is', () => {
    expect(workgroupArn(scope, 'wg')).toBe(
      'arn:aws-cn:athena:cn-north-1:123:workgroup/wg',
    );
    expect(databaseArns(scope, ['db', 'sales'])).toEqual([
      `${glue}:catalog`,
      `${glue}:database/default`,
      `${glue}:database/db`,
      `${glue}:database/sales`,
    ]);
    expect(tableArns(scope, ['db', 'sales'])).toEqual([
      `${glue}:catalog`,
      `${glue}:database/db`,
      `${glue}:table/db/*`,
      `${glue}:database/sales`,
      `${glue}:table/sales/*`,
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
