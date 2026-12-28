import { defineEntity, relation } from 'monorise/base';
import * as z from 'zod';

const config = defineEntity('user', {
  displayName: 'User',
  fields: {
    name: z.string().min(1),
    email: z.string().email(),
    avatar: z.string().optional(),
  },
  unique: ['email'],
  search: ['name'],
  relations: {
    channelIds: relation('channel'),
  },
});

export default config;
