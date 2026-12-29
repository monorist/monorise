import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type Entity as EntityType, defineEntity } from '../../../base';
import { EntityRepository } from '../../data/Entity';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { planGuardedChange, writeGuarded } from '../rule-guard';

// Runs against LocalStack: the guard is a DynamoDB condition, and what counts
// is that it refuses the same writes the rules do.

type Data = Record<string, unknown>;

const PROJECT = 'project' as unknown as EntityType;

const project = defineEntity('project', {
  fields: {
    code: z.string(),
    title: z.string().optional(),
    status: z.string().default('draft'),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    spent: z.number().default(0),
    budget: z.number().optional(),
    labels: z.array(z.string()).optional(),
    owner: z.object({ id: z.string(), level: z.number() }).optional(),
  },
  immutable: ['code'],
  rules: {
    endAfterStart: {
      fields: ['startDate', 'endDate'],
      check: ({ startDate, endDate }) =>
        !startDate || !endDate || endDate >= startDate,
      message: 'endDate is before startDate',
    },
    withinBudget: {
      fields: ['budget', 'spent'],
      check: ({ budget, spent }) =>
        budget === undefined || (spent ?? 0) <= budget,
      message: 'spent is over budget',
    },
    publishedLabels: {
      fields: ['status', 'labels', 'owner'],
      change: ({ prev, next }) =>
        prev?.status !== 'published' ||
        JSON.stringify(prev.labels) === JSON.stringify(next.labels),
      message: 'labels are fixed once published',
    },
  },
});

const TABLE_NAME = getTableName();
const client = createDynamoDbClient();
const repository = new EntityRepository(
  { project: { name: 'project' } } as never,
  TABLE_NAME,
  client,
  [],
);

let count = 0;
const create = async (data: Data) => {
  const id = `p${count++}`;
  await repository.createEntity(PROJECT, data as never, id);
  return id;
};
const stored = async (id: string) =>
  (await repository.getEntity(PROJECT, id, { consistentRead: true }))
    .data as Data;

const run = (
  id: string,
  operation: 'update' | 'adjust',
  values: Data,
  hooks: { afterRead?: () => Promise<unknown>; allowImmutable?: boolean } = {},
) => {
  const read = vi.fn(async (opts: { consistentRead: boolean }) => {
    const { data } = await repository.getEntity(PROJECT, id, opts);
    await hooks.afterRead?.();
    return data as Data;
  });
  const write = vi.fn((guard) =>
    operation === 'update'
      ? repository.updateEntity(PROJECT, id, { data: values as never }, guard)
      : repository.adjustEntity(
          PROJECT,
          id,
          values as Record<string, number>,
          guard,
        ),
  );
  const change = planGuardedChange(project, operation, values, hooks);
  return { read, write, result: writeGuarded(change, read, write) };
};

const messages = (result: Promise<unknown>) =>
  result.then(
    () => [],
    (err) => (err.issues ?? [err]).map((issue: Error) => issue.message),
  );

beforeAll(() => createTestTable(TABLE_NAME, client), 60000);
afterAll(() => deleteTestTable(TABLE_NAME, client), 60000);

describe('writeGuarded', () => {
  it('reads nothing for a change that touches no rule', async () => {
    const id = await create({ code: 'a' });
    const { read, result } = run(id, 'update', { title: 'New' });
    await result;
    expect(read).not.toHaveBeenCalled();
    expect(await stored(id)).toMatchObject({ title: 'New' });
  });

  it('checks a rule on the stored fields the body leaves out', async () => {
    const id = await create({ code: 'a', startDate: '2030-02-01' });
    expect(
      await messages(run(id, 'update', { endDate: '2030-01-01' }).result),
    ).toEqual(['endDate is before startDate']);
    await run(id, 'update', { endDate: '2030-03-01' }).result;
    expect(await stored(id)).toMatchObject({ endDate: '2030-03-01' });
  });

  it('refuses a change that a write made after the read breaks', async () => {
    const id = await create({ code: 'a', startDate: '2030-01-01' });
    const { write, result } = run(
      id,
      'update',
      { endDate: '2030-01-15' },
      {
        afterRead: () =>
          repository.updateEntity(PROJECT, id, {
            data: { startDate: '2030-02-01' } as never,
          }),
      },
    );
    expect(await messages(result)).toEqual(['endDate is before startDate']);
    expect(write).toHaveBeenCalledTimes(1);
    expect(await stored(id)).not.toHaveProperty('endDate');
  });

  it('writes again when the change still holds after such a write', async () => {
    const id = await create({ code: 'a', startDate: '2030-01-01' });
    const { read, write, result } = run(
      id,
      'update',
      { endDate: '2030-03-01' },
      {
        afterRead: () =>
          repository.updateEntity(PROJECT, id, {
            data: { startDate: '2030-02-01' } as never,
          }),
      },
    );
    await result;
    expect(read).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(2);
    expect(await stored(id)).toMatchObject({
      startDate: '2030-02-01',
      endDate: '2030-03-01',
    });
  });

  it('answers a conflict when the guarded fields keep changing', async () => {
    const id = await create({ code: 'a', startDate: '2030-01-01' });
    const change = planGuardedChange(project, 'update', {
      endDate: '2031-01-01',
    });
    let day = 1;
    await expect(
      writeGuarded(
        change,
        async (opts) =>
          (await repository.getEntity(PROJECT, id, opts)).data as Data,
        async (guard) => {
          await repository.updateEntity(PROJECT, id, {
            data: { startDate: `2030-01-0${++day}` } as never,
          });
          return repository.updateEntity(
            PROJECT,
            id,
            { data: { endDate: '2031-01-01' } as never },
            guard,
          );
        },
      ),
    ).rejects.toMatchObject({ code: 'TRANSACTION_CONFLICT' });
    expect(day).toBe(4);
    expect(await stored(id)).not.toHaveProperty('endDate');
  });

  it('guards lists and objects by value', async () => {
    const id = await create({
      code: 'a',
      status: 'published',
      labels: ['x', 'y'],
      owner: { level: 1.5, id: 'u1' },
    });
    const { write, result } = run(id, 'update', { labels: ['x', 'y'] });
    await result;
    expect(write).toHaveBeenCalledTimes(1);
    expect(await messages(run(id, 'update', { labels: ['y'] }).result)).toEqual(
      ['labels are fixed once published'],
    );
  });

  it("leaves the caller's own failed condition to the caller", async () => {
    const id = await create({ code: 'a', startDate: '2030-01-01' });
    const change = planGuardedChange(project, 'update', {
      endDate: '2030-02-01',
    });
    const write = vi.fn((guard) =>
      repository.updateEntity(
        PROJECT,
        id,
        { data: { endDate: '2030-02-01' } as never },
        {
          ...guard,
          ConditionExpression: `(${guard.ConditionExpression}) AND #data.#s = :s`,
          ExpressionAttributeNames: {
            ...guard.ExpressionAttributeNames,
            '#s': 'status',
          },
          ExpressionAttributeValues: {
            ...guard.ExpressionAttributeValues,
            ':s': { S: 'published' },
          },
        },
      ),
    );
    await expect(
      writeGuarded(change, async () => stored(id), write),
    ).rejects.toMatchObject({ code: 'CONDITIONAL_CHECK_FAILED' });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('answers not found for an entity that is not there', async () => {
    await expect(
      run('missing', 'update', { endDate: '2030-01-01' }).result,
    ).rejects.toMatchObject({ code: 'ENTITY_IS_UNDEFINED' });
  });

  it('refuses a lagging read only once the latest copy breaks the rule too', async () => {
    const id = await create({ code: 'a', startDate: '2030-01-01' });
    const read = vi.fn(async ({ consistentRead }) =>
      consistentRead ? stored(id) : { code: 'a', startDate: '2030-09-01' },
    );
    const values = { endDate: '2030-02-01' };
    await writeGuarded(
      planGuardedChange(project, 'update', values),
      read,
      (guard) =>
        repository.updateEntity(PROJECT, id, { data: values as never }, guard),
    );
    expect(read).toHaveBeenCalledTimes(2);
    expect(await stored(id)).toMatchObject(values);
  });
});

describe('immutable fields', () => {
  it('takes the stored value again, and refuses another', async () => {
    const id = await create({ code: 'a' });
    await run(id, 'update', { code: 'a', title: 'Same' }).result;
    expect(await messages(run(id, 'update', { code: 'b' }).result)).toEqual([
      "'code' can't be changed",
    ]);
    expect(await stored(id)).toMatchObject({ code: 'a', title: 'Same' });
  });

  it('lets Core services change them', async () => {
    const id = await create({ code: 'a' });
    await run(id, 'update', { code: 'b' }, { allowImmutable: true }).result;
    expect(await stored(id)).toMatchObject({ code: 'b' });
  });
});

describe('adjustments', () => {
  it('checks a rule on the stored value plus the amount', async () => {
    const id = await create({ code: 'a', budget: 0.3, spent: 0.1 });
    // 0.1 + 0.2 is over 0.3 in binary, but DynamoDB adds decimals.
    await run(id, 'adjust', { spent: 0.2 }).result;
    expect(await stored(id)).toMatchObject({ spent: 0.3 });
    expect(await messages(run(id, 'adjust', { spent: 0.1 }).result)).toEqual([
      'spent is over budget',
    ]);
  });

  it('never passes the limit when many run at once', async () => {
    const id = await create({ code: 'a', budget: 3, spent: 0 });
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => run(id, 'adjust', { spent: 1 }).result),
    );
    const written = results.filter(({ status }) => status === 'fulfilled');
    expect(written.length).toBeGreaterThan(0);
    expect(written.length).toBeLessThanOrEqual(3);
    expect(await stored(id)).toMatchObject({ spent: written.length });
  });
});

it('guards a whole number, however large, against the next one', () => {
  for (const spent of [1, 100, -7, 2 ** 52 + 1]) {
    const { ExpressionAttributeValues: values } =
      planGuardedChange(project, 'update', { budget: 1 }).guard({ spent }) ??
      {};
    const [low, high] = Object.values(values ?? {})
      .map(({ N }) => Number(N))
      .sort((a, b) => a - b);
    expect(low).toBeGreaterThanOrEqual(spent - 1);
    expect(low).toBeLessThan(spent);
    expect(high).toBeGreaterThan(spent);
    expect(high).toBeLessThanOrEqual(spent + 1);
  }
});
