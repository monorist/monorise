import { defineEntity, relation } from 'monorise/base';
import * as z from 'zod';

const config = defineEntity('channel', {
  displayName: 'Channel',
  fields: {
    name: z.string().min(1),
    description: z.string().optional(),
    createdBy: z.string(),
  },
  search: ['name'],
  relations: {
    messageIds: relation('message'),
  },
});

export default config;
