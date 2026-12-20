import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { GetEntityController } from '../get-entity.controller';

// `?latest=true` reads the latest write: the repository's strongly
// consistent read. Anything else reads as before.
const app = () => {
  const getEntity = vi.fn().mockResolvedValue({ entityId: 't1', data: {} });
  const hono = new Hono();
  hono.get(
    '/entity/:entityType/:entityId',
    new GetEntityController({ getEntity } as never).controller,
  );
  return { hono, getEntity };
};

describe('GET /entity/:entityType/:entityId', () => {
  it('reads strongly consistently with ?latest=true', async () => {
    const { hono, getEntity } = app();
    const res = await hono.request('/entity/team/t1?latest=true');

    expect(res.status).toBe(200);
    expect(getEntity).toHaveBeenCalledWith('team', 't1', {
      consistentRead: true,
    });
  });

  it('reads as before without it', async () => {
    for (const query of ['', '?latest=false', '?latest=1', '?latest']) {
      const { hono, getEntity } = app();
      await hono.request(`/entity/team/t1${query}`);
      expect(getEntity, query).toHaveBeenCalledWith('team', 't1', undefined);
    }
  });
});
