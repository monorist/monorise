import { defineEntity } from '@monorise/base';
import * as z from 'zod';

const config = defineEntity('user', {
  displayName: 'User',
  fields: {
    name: z.string(),
    age: z.number().optional(),
  },
});

export default config;
