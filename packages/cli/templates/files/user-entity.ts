import { defineEntity, mutual } from 'monorise/base';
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
  // Example mutual field, see monorise/mutuals/team-membership.ts
  mutuals: {
    teamIds: mutual(teamMembership),
  },
  search: ['displayName', 'email'],
  unique: ['email'],
});
