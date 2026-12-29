import { defineEntity, mutual } from 'monorise/base';
import * as z from 'zod';

const config = defineEntity('channel', {
  displayName: 'Channel',
  fields: {
    name: z.string().min(1),
    description: z.string().optional(),
    createdBy: z.string(),
  },
  search: ['name'],
  mutuals: {
    messageIds: mutual('message'),
  },
});

export default config;
