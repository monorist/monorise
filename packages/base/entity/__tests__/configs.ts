import * as z from 'zod';
import { defineEntity, defineLink, relation } from '..';

export const projectMember = defineLink({
  name: 'project-member',
  between: ['project', 'user'],
  data: z.object({
    role: z.enum(['viewer', 'editor']).default('viewer'),
    note: z.string().optional(),
  }),
});

export const project = defineEntity('project', {
  displayName: 'Project',
  fields: {
    name: z.string().min(1),
    code: z.string().regex(/^[A-Z]{2,6}$/),
    status: z.enum(['draft', 'published']).default('draft'),
    startDate: z.iso.date().optional(),
    endDate: z.iso.date().optional(),
    revision: z.number().int().default(0),
    taskCount: z.number().int().default(0),
  },
  immutable: ['code'],
  serverOnly: ['taskCount'],
  unique: ['code'],
  search: ['name', 'code'],
  relations: {
    team: relation('team', { one: true, required: true }),
    members: relation(projectMember, { min: 1 }),
  },
  rules: {
    endAfterStart: {
      fields: ['startDate', 'endDate'],
      check: ({ startDate, endDate }) =>
        !startDate || !endDate || endDate >= startDate,
      message: 'endDate is before startDate',
    },
    createdAsDraft: {
      fields: ['status'],
      on: ['create'],
      check: ({ status }) => status === 'draft',
      message: 'A project is created as a draft',
    },
    renameBumpsRevision: {
      fields: ['name', 'revision'],
      on: ['update'],
      change: ({ prev, next }) =>
        prev?.name === next.name || next.revision === (prev?.revision ?? 0) + 1,
      message: 'Renaming a project must bump its revision',
      path: 'revision',
    },
  },
  tags: { status: (entity) => [{ group: entity.data.status }] },
  updateConditions: {
    publish: { status: { $eq: 'draft' } },
    atRevision: {
      args: z.object({ revision: z.number() }),
      where: (_data, { revision }) => ({ revision: { $eq: revision } }),
    },
  },
});

export const team = defineEntity('team', { fields: { name: z.string() } });
export const user = defineEntity('user', { fields: { name: z.string() } });
export const entities = { project, team, user };
