import { defineMutual } from 'monorise/base';
import * as z from 'zod';

// A mutual between `user` and `team`, holding the member's role on that team.
// Defined once here, then used by both entities (see monorise/configs/user.ts
// and monorise/configs/team.ts), so both sides share its data.
export default defineMutual({
  name: 'team-membership',
  between: ['user', 'team'],
  data: z.object({
    role: z.enum(['member', 'admin']).default('member'),
  }),
});
