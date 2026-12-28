import { defineEntity, relation } from 'monorise/base';
import * as z from 'zod';

const config = defineEntity('buyer', {
  displayName: 'Buyer',
  fields: {
    name: z.string().min(1),
    email: z.string().email(),
  },
  unique: ['email'],
  search: ['name', 'email'],
  relations: {
    transactionIds: relation('transaction'),
  },
});

export default config;
