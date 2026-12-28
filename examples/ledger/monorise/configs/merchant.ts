import { defineEntity, relation } from 'monorise/base';
import * as z from 'zod';

const config = defineEntity('merchant', {
  displayName: 'Merchant',
  fields: {
    name: z.string().min(1),
    category: z.string().min(1),
    contactEmail: z.string().email(),
  },
  search: ['name'],
  relations: {
    transactionIds: relation('transaction'),
  },
  tags: {
    category: (entity) => [{ group: entity.data.category }],
  },
});

export default config;
