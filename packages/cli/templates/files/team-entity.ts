import { defineEntity, relation } from 'monorise/base';
import * as z from 'zod';
import teamMembership from '../mutuals/team-membership';

export default defineEntity('team', {
  displayName: 'Team',
  fields: {
    name: z.string().min(1, 'Team name is required'),
  },
  relations: {
    userIds: relation(teamMembership),
  },
  search: { fields: ['name'] },
});
