import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { ListEntitiesController } from '../list-entities.controller';

// The proxy describes `GET /entity/:type` by whether Core searches: a search
// has no page. These pin down what the controller reads from the query
// string, through Hono's parser as Core's router runs it.
const setup = () => {
  const empty = { items: [], totalCount: 0 };
  const entityRepository = {
    listEntities: vi.fn().mockResolvedValue(empty),
  };
  const searchRepository = {
    searchEntities: vi.fn().mockResolvedValue(empty),
  };
  type Repositories = ConstructorParameters<typeof ListEntitiesController>;
  const controller = new ListEntitiesController(
    entityRepository as unknown as Repositories[0],
    searchRepository as unknown as Repositories[1],
  );
  const app = new Hono();
  app.get('/entity/:entityType', controller.controller);
  return { app, entityRepository, searchRepository };
};

describe('ListEntitiesController: the query string it reads', () => {
  it('searches on the trimmed query, without a page', async () => {
    const { app, entityRepository, searchRepository } = setup();
    const response = await app.request(
      '/entity/order?query=%20ann+&limit=5&lastKey=k1',
    );
    expect(response.status).toBe(200);
    expect(searchRepository.searchEntities).toHaveBeenCalledWith(
      'order',
      'ann',
    );
    expect(entityRepository.listEntities).not.toHaveBeenCalled();
  });

  it('lists, with its page, when the query is blank', async () => {
    const { app, entityRepository, searchRepository } = setup();
    const response = await app.request(
      '/entity/order?query=%20+&limit=5&lastKey=k1',
    );
    expect(response.status).toBe(200);
    expect(searchRepository.searchEntities).not.toHaveBeenCalled();
    expect(entityRepository.listEntities).toHaveBeenCalledWith({
      entityType: 'order',
      limit: 5,
      options: { lastKey: 'k1' },
    });
  });
});
