import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { CreateMutualController } from '../create-mutual.controller';

// The route guard checks the asEntity that `queryParam` reads, so the
// controller has to create that same one.
describe('CreateMutualController: asEntity', () => {
  it.each([
    ['asEntity=payment', 'payment'],
    ['%61sEntity=payment&asEntity=order', 'payment'],
    ['asEntity=payment&asEntity=order', 'payment'],
    ['', undefined],
  ])('reads %s', async (query, asEntity) => {
    const createMutual = vi.fn(async () => ({ mutual: {} }));
    const app = new Hono();
    app.post(
      '/mutual/:byEntityType/:byEntityId/:entityType/:entityId',
      new CreateMutualController({ createMutual } as never).controller,
    );

    await app.request(`/mutual/learner/1/course/9?${query}`, {
      method: 'POST',
      body: '{}',
    });

    expect(createMutual).toHaveBeenCalledWith(
      expect.objectContaining({ options: { asEntity } }),
    );
  });
});
