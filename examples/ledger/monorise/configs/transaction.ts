import { defineEntity, relation } from 'monorise/base';
import * as z from 'zod';

const config = defineEntity('transaction', {
  displayName: 'Transaction',
  fields: {
    amount: z.number().int().min(0),
    type: z.enum(['sale', 'refund', 'discount']),
    description: z.string().optional(),
    transactionDate: z.string().datetime(),
    status: z.enum(['pending', 'completed', 'failed']).optional(),
    // Denormalized fields for tag processors (mutuals aren't in entity.data)
    merchantId: z.string(),
    buyerId: z.string(),
  },
  search: ['description'],
  relations: {
    merchantIds: relation('merchant'),
    buyerIds: relation('buyer'),
  },
  tags: {
    date: (entity) => [{ sortValue: entity.data.transactionDate }],
    'merchant-date': (entity) => {
      if (!entity.data.merchantId) return [];
      return [
        {
          group: entity.data.merchantId,
          sortValue: entity.data.transactionDate,
        },
      ];
    },
    'buyer-date': (entity) => {
      if (!entity.data.buyerId) return [];
      return [
        {
          group: entity.data.buyerId,
          sortValue: entity.data.transactionDate,
        },
      ];
    },
    type: (entity) => [{ group: entity.data.type }],
  },
});

export default config;
