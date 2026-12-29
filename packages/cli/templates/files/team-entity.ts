import { defineEntity, mutual } from 'monorise/base';
import * as z from 'zod';
import teamMembership from '../mutuals/team-membership';

export default defineEntity('team', {
  displayName: 'Team',
  fields: {
    name: z.string().min(1, 'Team name is required'),
  },
  mutuals: {
    userIds: mutual(teamMembership),
  },
  search: ['name'],
});
