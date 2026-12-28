import { defineEntity, relation } from 'monorise/base';
import * as z from 'zod';

const config = defineEntity('message', {
  displayName: 'Message',
  fields: {
    content: z.string().min(1),
    channelId: z.string(),
    authorId: z.string(),
    authorName: z.string(),
  },
  relations: {
    channelIds: relation('channel'),
  },
});

export default config;
