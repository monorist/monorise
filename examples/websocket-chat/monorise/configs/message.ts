import { defineEntity, mutual } from 'monorise/base';
import * as z from 'zod';

const config = defineEntity('message', {
  displayName: 'Message',
  fields: {
    content: z.string().min(1),
    channelId: z.string(),
    authorId: z.string(),
    authorName: z.string(),
  },
  mutuals: {
    channelIds: mutual('channel'),
  },
});

export default config;
