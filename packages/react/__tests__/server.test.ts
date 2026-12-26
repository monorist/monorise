import type { Entity } from '@monorise/base';
import { describe, expect, it, vi } from 'vitest';
import { createServerReader } from '../server';

// In Node, as on a server: a browser's Request drops cookies.

const TEAM = 'team' as unknown as Entity;

const answers = (name: string): Record<string, unknown> => ({
  '/api/core/entity/team/t1': {
    entityType: TEAM,
    entityId: 't1',
    data: { name },
  },
});

const makeReader = (body: Record<string, unknown>, headers?: HeadersInit) => {
  const handler = vi.fn(async (request: Request) => {
    const url = new URL(request.url);
    const answer = body[url.pathname + url.search];
    return answer
      ? Response.json(answer)
      : Response.json(
          { code: 'ENTITY_NOT_FOUND', message: 'Not found' },
          { status: 404 },
        );
  });
  return { handler, reader: createServerReader({ handler, headers }) };
};

describe('createServerReader', () => {
  it("calls the handler with the visitor's headers, not the page's own", async () => {
    const { reader, handler } = makeReader(answers('Falcons'), {
      cookie: 'session=1',
      'content-length': '12',
      'if-none-match': 'etag',
    });
    const { data } = await reader.getEntity(TEAM, 't1');

    expect(data?.data).toMatchObject({ name: 'Falcons' });
    const { headers } = handler.mock.calls[0][0];
    expect(headers.get('cookie')).toBe('session=1');
    expect(headers.get('content-length')).toBeNull();
    expect(headers.get('if-none-match')).toBeNull();
  });

  it('returns a refusal as an error and leaves it out of the data', async () => {
    const { reader } = makeReader({});
    const { data, error } = await reader.getEntity(TEAM, 'nope');

    expect(data).toBeUndefined();
    expect(error).toMatchObject({ status: 404, code: 'ENTITY_NOT_FOUND' });
    expect(reader.serverData()).toEqual({ reads: [] });
  });

  it.each(['', '.', '..', 'a/b', 'a?b', '%2e%2e', undefined])(
    'refuses the ID %j, which would read another route',
    async (id) => {
      const { reader, handler } = makeReader(answers('Falcons'));
      const { error } = await reader.getEntity(TEAM, id as string);

      expect(error?.code).toBe('INVALID_PATH_SEGMENT');
      expect(handler).not.toHaveBeenCalled();
    },
  );
});
