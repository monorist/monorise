import { defineEntity } from 'monorise/base';
import * as z from 'zod';

const config = defineEntity('wallet', {
  displayName: 'Wallet',
  fields: {
    name: z.string().min(1),
    balance: z.number().default(0),
  },
  adjustmentConditions: {
    withdraw: (data, adjustments) => ({
      balance: { $gte: Math.abs(adjustments.balance ?? 0) },
    }),
    deposit: (data, adjustments) => ({
      balance: { $lte: 1000000 - (adjustments.balance ?? 0) },
    }),
  },
});

export default config;
