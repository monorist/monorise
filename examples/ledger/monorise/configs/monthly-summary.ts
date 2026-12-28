import { defineEntity, relation } from 'monorise/base';
import * as z from 'zod';

const config = defineEntity('monthly-summary', {
  displayName: 'Monthly Summary',
  fields: {
    merchantId: z.string(),
    month: z.string(),
    totalSales: z.number().default(0),
    totalRefunds: z.number().default(0),
    totalDiscounts: z.number().default(0),
    netTotal: z.number().default(0),
    count: z.number().default(0),
  },
  relations: {
    merchantIds: relation('merchant'),
  },
  tags: {
    month: (entity) => [{ sortValue: entity.createdAt }],
    merchant: (entity) => {
      if (!entity.data.merchantId) return [];
      return [{ group: entity.data.merchantId }];
    },
  },
});

export default config;
