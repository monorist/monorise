import { defineEntity, relation } from 'monorise/base';
import * as z from 'zod';
import teamMembership from '../mutuals/team-membership';

export default defineEntity('user', {
  displayName: 'User',
  fields: {
    displayName: z.string().min(1, 'Display name is required'),
    email: z.email('Valid email is required'),
    firstName: z.string().optional(),
    lastName: z.string().optional(),
  },
  // Example relation, see monorise/mutuals/team-membership.ts
  relations: {
    teamIds: relation(teamMembership),
  },
  search: { fields: ['displayName', 'email'] },
  unique: ['email'],
});
