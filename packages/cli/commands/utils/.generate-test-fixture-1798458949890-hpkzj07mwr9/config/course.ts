
      import { z } from 'zod';
      export default {
        name: 'course',
        displayName: 'Course',
        baseSchema: z.object({ title: z.string() }).partial(),
      };
      