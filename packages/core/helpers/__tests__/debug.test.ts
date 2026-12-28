import { inspect } from 'node:util';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { z as z4 } from 'zod/v4';
import * as mini from 'zod/v4-mini';
import * as core from 'zod/v4/core';
import { StandardError } from '../../errors/standard-error';
import generalErrorHandler from '../../middlewares/general-error-handler';
import { handler as createEntityHandler } from '../../processors/create-entity-processor';
import { debugLog, forLog, jsonForLog } from '../debug';

describe('debugLog', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('logs nothing unless MONORISE_DEBUG is set', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    for (const value of [undefined, '', '0', 'false', 'FALSE', ' Off ', 'no']) {
      if (value === undefined) vi.stubEnv('MONORISE_DEBUG', undefined as never);
      else vi.stubEnv('MONORISE_DEBUG', value);
      debugLog('[MONORISE_DEBUG] trace', { payload: 'secret' });
    }

    expect(log).not.toHaveBeenCalled();
  });

  it('logs when MONORISE_DEBUG is set', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('MONORISE_DEBUG', '1');

    debugLog('[MONORISE_DEBUG] trace', { id: 1 });

    expect(log).toHaveBeenCalledWith('[MONORISE_DEBUG] trace', { id: 1 });
  });
});

describe('forLog', () => {
  beforeEach(() => vi.stubEnv('MONORISE_DEBUG', ''));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('keeps IDs and field names, and the type of every other value', () => {
    expect(
      forLog({
        entityType: 'user',
        entityId: 'u1',
        mutualIds: ['a', 'b'],
        data: { email: 'secret', age: 7, tags: ['secret'], none: null },
      }),
    ).toEqual({
      entityType: 'user',
      entityId: 'u1',
      mutualIds: ['a', 'b'],
      data: {
        email: '[string]',
        age: '[number]',
        tags: ['[string]'],
        none: null,
      },
    });
  });

  it('reads DynamoDB items the same way', () => {
    expect(
      forLog({
        PK: { S: 'UNIQUE#email#secret' },
        entityId: { S: 'u1' },
        data: { M: { email: { S: 'secret' } } },
      }),
    ).toEqual({
      PK: { S: '[string]' },
      entityId: { S: 'u1' },
      data: { M: { email: { S: '[string]' } } },
    });
  });

  it('keeps nothing in data, whatever its fields are called', () => {
    const data = { eventName: 'secret', Code: 'secret', id: ['secret'] };
    const event = {
      id: 'e1',
      source: 'core',
      detail: { entityType: 'user', entityPayload: data, data },
      Item: { entityId: { S: 'u1' }, data: { M: { id: { S: 'secret' } } } },
      replicated: { M: { id: { S: 'secret' } } },
    };
    const logged = forLog(event);

    expect(JSON.stringify(logged)).not.toContain('secret');
    expect(logged).toMatchObject({
      id: 'e1',
      source: 'core',
      detail: { entityType: 'user' },
      Item: { entityId: { S: 'u1' } },
    });
  });

  it('leaves the value out of a unique clash', () => {
    const message = (value: string) =>
      (
        forLog(
          new StandardError(
            'UNIQUE_VALUE_EXISTS',
            `email '${value}' already exists`,
          ),
        ) as Error
      ).message;
    expect(message('secret')).toBe("email '[string]' already exists");
    expect(message("sec'ret\n'secret")).toBe("email '[string]' already exists");
  });

  it("keeps a unique clash's details, which name the field only", () => {
    const clash = new StandardError(
      'UNIQUE_VALUE_EXISTS',
      "email 'secret' already exists",
      undefined,
      undefined,
      { field: 'email', operationIndex: 1 },
    );
    const stored = new StandardError('TRANSACTION_FAILED', 'failed', null, {
      reason: clash,
    });

    expect(forLog(clash)).toMatchObject({
      message: "email '[string]' already exists",
      details: { field: 'email', operationIndex: 1 },
    });
    expect(jsonForLog({ err: clash })).not.toContain('secret');
    expect(jsonForLog({ err: clash })).toContain('"field": "email"');
    expect(JSON.parse((forLog(stored) as { context: string }).context)).toEqual(
      {
        reason: {
          code: 'UNIQUE_VALUE_EXISTS',
          message: "email '[string]' already exists",
          details: { field: 'email', operationIndex: 1 },
        },
      },
    );
  });

  it('keeps the code and message of an error stored as JSON', () => {
    const rejected = (error: Error) => ({ status: 'rejected', reason: error });
    const logged = forLog(
      new StandardError(
        'MUTUAL_PROCESSOR_ERROR',
        'Mutual processor error',
        null,
        {
          results: {
            addEntities: [
              rejected(new StandardError('MUTUAL_EXISTS', 'Entities linked')),
              rejected(
                new StandardError(
                  'UNIQUE_VALUE_EXISTS',
                  "email 'secret' already exists",
                ),
              ),
              rejected(
                Object.assign(new Error('unseen'), {
                  name: 'ValidationException',
                  $fault: 'client',
                  $metadata: { requestId: 'r1' },
                  input: 'secret',
                }),
              ),
            ],
          },
          body: { detail: { data: { code: 'secret', message: 'secret' } } },
        },
      ),
    ) as { context: string };

    expect(logged.context).not.toContain('secret');
    expect(JSON.parse(logged.context).results.addEntities).toMatchObject([
      { reason: { code: 'MUTUAL_EXISTS', message: 'Entities linked' } },
      {
        reason: {
          code: 'UNIQUE_VALUE_EXISTS',
          message: "email '[string]' already exists",
        },
      },
      {
        status: 'rejected',
        reason: { name: 'ValidationException', $metadata: { requestId: 'r1' } },
      },
    ]);
  });

  it.each([
    ['an entity', 'user#u1', '#METADATA#'],
    ['a relationship', 'user#u1', 'order#o1'],
    ['a list row', 'LIST#user', 'user#u1'],
    ['a relationship itself', 'MUTUAL#m1', '#METADATA#'],
  ])("keeps a stream record's keys: %s", (_what, PK, SK) => {
    const record = {
      eventName: 'MODIFY',
      dynamodb: { Keys: { PK: { S: PK }, SK: { S: SK } } },
    };
    expect(forLog({ record })).toEqual({ record });
  });

  // These keys are made of a user's values, or of a ticket that lets them in.
  it.each([
    ['UNIQUE#email#secret', 'user', 'UNIQUE#[string]', '[string]'],
    ['EMAIL#secret', 'user#u1', 'EMAIL#[string]', '[string]'],
    ['SEARCH#user', 'secret#u1', 'SEARCH#[string]', '[string]'],
    ['TICKET#secret', '#METADATA#', 'TICKET#[string]', '[string]'],
    ['user#u1', 'TAG#user#region#secret', 'user#u1', 'TAG#[string]'],
  ])('leaves values out of the keys %s, %s', (PK, SK, loggedPK, loggedSK) => {
    expect(forLog({ Keys: { PK: { S: PK }, SK: { S: SK } } })).toEqual({
      Keys: { PK: { S: loggedPK }, SK: { S: loggedSK } },
    });
  });

  it("keeps the name, message and frames of any other error in an error's context", () => {
    const logged = forLog(
      new StandardError('SOME_ERROR', 'It failed', null, {
        aws: Object.assign(new Error('Rate exceeded'), {
          name: 'ThrottlingException',
          $fault: 'client',
        }),
        plain: Object.assign(new TypeError('Not a function'), {
          input: 'secret',
        }),
        refused: z.object({ age: z.number() }).safeParse({ age: 'secret' })
          .error,
        // Zod 4 hides its issues, and its message quotes them.
        refused4: z4
          .object({ age: z4.number({ error: () => 'secret' }) })
          .safeParse({ age: 'secret' }).error,
        // A record, or another system's error, can have these fields too.
        user: { name: 'secret', message: 'secret', stack: 'secret' },
        remote: {
          name: 'secret',
          message: 'secret',
          stack: 'Error: secret\n    at secret (f.js:1:1)',
        },
      }),
    ) as { context: string };

    expect(logged.context).not.toContain('secret');
    expect(JSON.parse(logged.context)).toMatchObject({
      aws: { name: 'ThrottlingException', message: 'Rate exceeded' },
      plain: {
        name: 'TypeError',
        message: 'Not a function',
        stack: expect.stringMatching(/^\s+at /),
      },
      refused: { name: 'ZodError', message: 'age: invalid_type' },
      refused4: { name: 'ZodError', message: 'age: invalid_type' },
    });
  });

  it("keeps the causes of an error in an error's context", () => {
    const looped = new Error('looped');
    looped.cause = looped;
    const { context } = forLog(
      new StandardError('SOME_ERROR', 'It failed', null, {
        caused: new Error('outer', { cause: new Error('inner') }),
        several: new AggregateError([new Error('one')], 'all failed'),
        own: new StandardError('OTHER', 'other', new Error('underneath')),
        looped,
      }),
    ) as { context: string };

    expect(JSON.parse(context)).toMatchObject({
      caused: { message: 'outer', cause: { message: 'inner' } },
      several: { message: 'all failed', errors: [{ message: 'one' }] },
      own: { code: 'OTHER', lastError: { message: 'underneath' } },
      looped: { message: 'looped', cause: { message: 'looped' } },
    });
  });

  it('keeps few frames of each error in a context', () => {
    const { context } = new StandardError('SOME_ERROR', 'It failed', null, {
      reason: new Error('failed'),
    });
    expect(JSON.parse(context as string).reason.stack.split('\n').length).toBe(
      3,
    );
  });

  it('takes a long run of blank lines for a stack in no time', () => {
    const started = Date.now();
    forLog({ message: 'x', stack: '\n'.repeat(200_000) });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('leaves the text out of a JSON syntax error', async () => {
    const error = await new Response('secret')
      .json()
      .catch((err: unknown) => err);
    expect((error as Error).message).toContain('secret');
    expect(forLog(error)).toMatchObject({
      name: 'SyntaxError',
      message: expect.stringMatching(/"\[string\]" is not valid JSON$/),
    });
  });

  it("keeps an error's cause, and the errors of an aggregate", () => {
    const failed = new Error('Failed', { cause: new Error('Timed out') });
    expect(forLog(failed)).toMatchObject({ cause: { message: 'Timed out' } });
    expect(
      forLog(new AggregateError([new Error('First')], 'All failed')),
    ).toMatchObject({ message: 'All failed', errors: [{ message: 'First' }] });
  });

  it('says which lock conflicted, and at what version', () => {
    const lock = {
      PK: { S: 'MUTUAL#order#o1#item' },
      SK: { S: '#LOCK#' },
      version: { S: '2026-01-01T00:00:00.000Z' },
      expiresAt: { N: '1767225600' },
    };
    const conflict = new StandardError(
      'MUTUAL_LOCK_CONFLICT',
      'Lock conflict',
      null,
      { lock },
    );
    const { context } = forLog(conflict) as { context: string };
    expect(JSON.parse(context)).toEqual({
      lock: { ...lock, expiresAt: { N: '[string]' } },
    });

    // An entity's tag lock, though a tag's own rows hold values.
    const Keys = { PK: { S: 'TAG#order#o1' }, SK: { S: '#LOCK#' } };
    expect(forLog({ Keys, lock: Keys })).toEqual({ Keys, lock: Keys });
  });

  it('keeps the keys of no other row, nor of one in data', () => {
    const logged = forLog({
      item: { PK: { S: 'UNIQUE#email#secret' }, SK: { S: 'user#u1' } },
      tag: { PK: { S: 'TAG#user#city#secret' }, SK: { S: 'user#u1' } },
      data: { PK: { S: 'secret' }, SK: { S: '#LOCK#' } },
    });
    expect(JSON.stringify(logged)).not.toContain('secret');
  });

  it('does not take an object under an ID key for an ID', () => {
    expect(forLog({ entityId: { email: 'secret' } })).toEqual({
      entityId: { email: '[string]' },
    });
  });

  it("keeps an error's message, code, frames and lastError, not the data on it", () => {
    const cancelled = Object.assign(new Error('Transaction cancelled'), {
      $fault: 'client',
      CancellationReasons: [
        { Code: 'ConditionalCheckFailed', Item: { email: { S: 'secret' } } },
      ],
      $metadata: { requestId: 'r1', httpStatusCode: 400 },
    });
    const logged = forLog(
      new StandardError('TRANSACTION_FAILED', 'Failed', cancelled, {
        entityId: 'u1',
        payload: { email: 'secret' },
      }),
    ) as Record<string, unknown>;

    expect(JSON.stringify(logged)).not.toContain('secret');
    expect(logged).toMatchObject({
      message: 'Failed',
      code: 'TRANSACTION_FAILED',
      stack: expect.stringContaining('debug.test.ts'),
      lastError: {
        message: 'Transaction cancelled',
        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
        $metadata: { requestId: 'r1', httpStatusCode: 400 },
      },
    });
    expect(JSON.parse(logged.context as string)).toEqual({
      entityId: 'u1',
      payload: { email: '[string]' },
    });
  });

  it('names the fields a ZodError refused, not their values', () => {
    const { error } = z
      .object({ role: z.enum(['a', 'b']) })
      .safeParse({ role: 'secret' });
    const logged = forLog(error) as { message: string };

    expect(logged.message).toBe('role: invalid_enum_value');
    expect(JSON.stringify(logged)).not.toContain('secret');
  });

  // They name their errors `$ZodError`.
  it.each([
    ['zod/v4-mini', mini.safeParse],
    ['zod/v4/core', core.safeParse],
  ])(
    'names the fields a %s error refused, not their values',
    (_name, safeParse) => {
      const schema = mini.object({
        age: mini.number({ error: () => 'secret' }),
      });
      const { error } = safeParse(schema, { age: 'secret' });
      const logged = forLog(error) as Error;
      const { context } = forLog(
        new StandardError('SOME_ERROR', 'It failed', null, { error }),
      ) as { context: string };

      expect(logged.message).toBe('age: invalid_type');
      expect(JSON.parse(context).error.message).toBe('age: invalid_type');
      expect(inspect([logged, context], { depth: 20 })).not.toContain('secret');
    },
  );

  it('takes anything, including a value that contains itself', () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(forLog(loop)).toEqual({ self: '[circular]' });
    expect(forLog('secret')).toBe('[string]');
    expect(forLog(undefined)).toBeUndefined();
  });

  it('changes nothing with MONORISE_DEBUG set', () => {
    vi.stubEnv('MONORISE_DEBUG', '1');
    const value = { data: { email: 'secret' } };
    expect(forLog(value)).toBe(value);
  });
});

describe('jsonForLog', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['', '1'])(
    "keeps an error's message with MONORISE_DEBUG=%j",
    (flag) => {
      vi.stubEnv('MONORISE_DEBUG', flag);
      const json = jsonForLog({ reason: new Error('Rate exceeded') });
      expect(JSON.parse(json).reason.message).toBe('Rate exceeded');
    },
  );
});

describe("Core's error logs", () => {
  beforeEach(() => vi.stubEnv('MONORISE_DEBUG', ''));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const failure = () =>
    new StandardError('SOME_ERROR', 'It failed', null, {
      data: { email: 'secret' },
    });
  const printed = (log: { mock: { calls: unknown[][] } }) =>
    log.mock.calls.map((call) => inspect(call, { depth: 20 })).join('\n');

  it('names the route of a failed request, not the values in its path', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = new Hono()
      .onError(generalErrorHandler({ nanoid: () => 'e1' } as never))
      .use('/core/*', (_c, next) => next())
      .get(
        '/core/entity/:entityType/unique/:uniqueField/:uniqueFieldValue',
        () => {
          throw failure();
        },
      )
      .get('/core/app/greet/:person', () => {
        throw failure();
      });

    await app.request('/core/entity/user/unique/email/secret');
    await app.request('/core/app/greet/secret');

    expect(warn.mock.calls.map(([, line]) => line.path)).toEqual([
      '/core/entity/user/unique/email/:uniqueFieldValue',
      '/core/app/greet/:person',
    ]);
  });

  it('leave out values when a request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = new Hono()
      .onError(generalErrorHandler({ nanoid: () => 'e1' } as never))
      .get('/', () => {
        throw failure();
      });

    expect((await app.request('/')).status).toBe(500);
    expect(printed(warn)).toContain('It failed');
    expect(printed(warn)).toContain('email');
    expect(printed(warn)).not.toContain('secret');
  });

  it('leave out values when a processor fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const createEntity = vi.fn().mockRejectedValue(failure());
    const detail = {
      entityType: 'user',
      entityId: 'u1',
      entityPayload: { email: 'secret' },
    };
    await createEntityHandler({ entityService: { createEntity } } as never)({
      Records: [{ messageId: 'm1', body: JSON.stringify({ detail }) }],
    } as never);

    expect(createEntity).toHaveBeenCalled();
    expect(printed(error)).toContain('u1');
    expect(printed(error)).not.toContain('secret');
  });
});
