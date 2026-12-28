
      import { defineApiKeyPolicies } from '../../../../base/utils/api-key-policy';
      export default defineApiKeyPolicies({
        reporting: 'read',
        editor: { entities: { course: { read: '*', create: ['title'] } } },
      });
      