
    import { z } from 'zod';
    import { createEntityConfig } from '../../../../base/utils';
    const course = createEntityConfig({
      name: 'course',
      displayName: 'Course',
      baseSchema: z.object({ title: z.string() }).partial(),
      createSchema: z.object({ title: z.string() }),
    });
    export default { EntityConfig: { course } };
    