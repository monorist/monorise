// Checked by `npm run typecheck`: every @ts-expect-error has to fire.
import * as z from 'zod';
import {
  type EntityCreate,
  type EntityData,
  type EntityServerCreate,
  type EntityServerUpdate,
  type EntityUpdate,
  type MutualDataOf,
  type MutualField,
  defineEntity,
  deriveSchemas,
  mutual,
  withRules,
} from '..';
import { project, projectMember } from './configs';

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B
  ? 1
  : 2
  ? true
  : false;
const assert = <_T extends true>() => {};

// A read: defaults filled in, no mutual fields.
type Data = EntityData<typeof project>;
assert<Equals<Data['status'], 'draft' | 'published'>>();
assert<Equals<Data['startDate'], string | undefined>>();
assert<Equals<Data['taskCount'], number>>();
assert<Equals<Extract<keyof Data, 'team' | 'members'>, never>>();
assert<
  Equals<
    MutualDataOf<typeof projectMember>,
    { role: 'viewer' | 'editor'; note?: string | undefined }
  >
>();

// A client's create.
type Create = EntityCreate<typeof project>;
const body = { name: 'Apollo', code: 'APL', team: 't1' };
export const created: Create[] = [
  body,
  { ...body, members: ['u1', { id: 'u2', data: { role: 'editor' } }] },
  // @ts-expect-error team is required
  { name: 'Apollo', code: 'APL' },
  // @ts-expect-error a required mutual field can't be null
  { ...body, team: null },
  // @ts-expect-error taskCount is serverOnly
  { ...body, taskCount: 1 },
  // @ts-expect-error the mutual types its data
  { ...body, members: [{ id: 'u2', data: { role: 'boss' } }] },
];
export const serverCreated: EntityServerCreate<typeof project> = {
  ...body,
  taskCount: 1,
};

// A client's update.
export const updated: EntityUpdate<typeof project>[] = [
  {},
  { endDate: '2026-03-01', members: ['u1'] },
  // @ts-expect-error code is immutable
  { code: 'NEW' },
  // @ts-expect-error taskCount is serverOnly
  { taskCount: 1 },
];
export const serverUpdated: EntityServerUpdate<typeof project> = {
  code: 'NEW',
  taskCount: 1,
};

// Forms pick from the stored schema.
const dates = withRules(
  project,
  deriveSchemas(project).stored.pick({ startDate: true, endDate: true }),
);
assert<
  Equals<
    z.infer<typeof dates>,
    { startDate?: string | undefined; endDate?: string | undefined }
  >
>();
// @ts-expect-error not a field
deriveSchemas(project).stored.pick({ nope: true });
assert<
  Equals<
    z.input<ReturnType<typeof deriveSchemas<typeof project>>['create']>,
    Create
  >
>();

const fields = { opensAt: z.iso.datetime(), closesAt: z.iso.datetime() };
export const refused = () => [
  defineEntity('event', {
    fields,
    // @ts-expect-error not a field
    immutable: ['startsAt'],
  }),
  defineEntity('event', {
    fields,
    // @ts-expect-error not a field
    search: ['title'],
  }),
  defineEntity('event', {
    fields,
    rules: {
      // @ts-expect-error not a field
      unknown: { fields: ['startsAt'], check: () => true, message: '' },
    },
  }),
  defineEntity('event', {
    fields,
    rules: {
      undeclared: {
        fields: ['opensAt'],
        // @ts-expect-error reads closesAt without declaring it
        check: (next) => !next.closesAt,
        message: '',
      },
    },
  }),
  // @ts-expect-error not a role
  mutual(projectMember, { data: { role: 'boss' } }),
  mutual(projectMember, {
    data: ({ current }) => {
      // @ts-expect-error a stored mutual can lack a field with a default
      const role: string | undefined = current && current.role.trim();
      return { role: current?.role ?? 'editor' };
    },
  }),
];

// Conditions are typed by the fields, and their args by their schema.
defineEntity('event-two', {
  fields,
  updateConditions: {
    before: {
      args: z.object({ at: z.string() }),
      where: (data, { at }) => {
        assert<Equals<typeof at, string>>();
        assert<Equals<typeof data.opensAt, string | undefined>>();
        return { opensAt: { $lt: at } };
      },
    },
  },
});

export const anyRelation: MutualField = mutual(projectMember, {
  data: { role: 'editor' },
});
