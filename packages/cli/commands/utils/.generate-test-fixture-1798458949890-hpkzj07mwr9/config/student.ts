
      import { z } from 'zod';
      // Hand-rolled mutual object bypassing createMutualConfig's own runtime guard — this
      // exercises generate.ts's own build-time defense-in-depth check, which must catch a
      // mutual config that satisfies the MutualConfig shape without going through the factory.
      const badMutual = {
        entities: ['student', 'course'],
        mutualDataSchema: z.object({ role: z.string() }),
        asEntity: { name: 'enrollment', finalSchema: z.object({ role: z.string() }) },
      };
      export default {
        name: 'student',
        displayName: 'Student',
        baseSchema: z.object({ name: z.string() }).partial(),
        mutual: {
          mutualSchema: z.object({ courseIds: z.string().array() }).partial(),
          mutualFields: {
            courseIds: { entityType: 'course', mutual: badMutual },
          },
        },
      };
      