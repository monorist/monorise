import { describe, expect, it } from 'vitest';
import type { AnalyticsArgs } from '../analytics';
import { modelSchedule } from '../analytics-schedule';

// Declared outside the config, as the docs show. `npm run typecheck` fails if
// AnalyticsArgs stops taking them.
const queries = {
  'daily-summary': {
    sql: 'SELECT day FROM daily WHERE day >= ?',
    parameters: { from: { type: 'date' } },
  },
} as const;
const models = {
  daily: {
    schedule: 'cron(0 1 * * ? *)',
    partitionColumn: 'day',
    sql: 'SELECT 1 AS day',
  },
};
const args: AnalyticsArgs = { queryApi: { queries }, models };

describe("a model's schedule", () => {
  it.each([
    args.models?.daily.schedule as string,
    'rate(1 day)',
    'at(2026-01-01T00:00:00)',
  ])('takes %s', (schedule) => {
    expect(modelSchedule('daily', schedule)).toBe(schedule);
  });

  it.each(['', 'daily', '0 1 * * ? *', 'rate()', 'cron(0 1 * * ? *'])(
    'refuses %j before anything is deployed',
    (schedule) => {
      expect(() => modelSchedule('daily', schedule)).toThrow(
        'Analytics model daily requires a schedule',
      );
    },
  );
});
