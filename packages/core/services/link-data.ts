import {
  type AnyEntity,
  type Entity as EntityType,
  type Relation,
  linkSchemas,
} from '@monorise/base';
import { z } from 'zod';
import {
  type EntityConfigs,
  entityConfigOf,
  linkBetween,
  linksIn,
  relationsOf,
} from '../helpers/entity-config';
import {
  type WriteAccess,
  parseCreate,
  parseUpdate,
  requireEntity,
} from './write-body';

type Data = Record<string, unknown>;

export type LinkRules = {
  /** The type each link is also stored as an entity of, if any. */
  asEntity?: AnyEntity;
  /**
   * Parses a new link's data, defaults filled in. `relations` are those of
   * the entity it's also stored as.
   */
  parseNew: (
    data: unknown,
    access: WriteAccess,
  ) => { data: Data; relations: Data };
  /** Parses a change to a link's data: only the keys it names. */
  parsePatch: (data: unknown, access: WriteAccess) => Data;
};

const anyData = z.record(z.string(), z.unknown());

/**
 * How the data of the links between two types is checked. `asEntity` is the
 * type the caller asks to store the link as, over the link's own.
 *
 * Two types with no `defineLink` between them take any data, unchecked.
 */
export const linkRules = (
  configs: EntityConfigs,
  a: EntityType | string,
  b: EntityType | string,
  asEntity?: EntityType | string,
): LinkRules => {
  const link = linkBetween(configs, a, b);
  const storedAs = asEntity ?? link?.asEntity;
  if (storedAs) {
    const entity = requireEntity(configs, storedAs);
    return {
      asEntity: entity,
      parseNew: (data, access) => parseCreate(entity, data ?? {}, access),
      parsePatch: (data, access) => {
        const patch = parseUpdate(entity, data, access);
        const [relation] = Object.keys(patch.relations);
        if (relation) {
          throw new z.ZodError([
            {
              code: 'custom',
              path: [relation],
              message: `'${relation}' can't be changed through the link`,
              input: data,
            },
          ]);
        }
        return patch.data;
      },
    };
  }
  if (!link) {
    return {
      parseNew: (data) => ({ data: anyData.parse(data ?? {}), relations: {} }),
      parsePatch: (data) => anyData.parse(data),
    };
  }
  const { create, update } = linkSchemas(link);
  return {
    parseNew: (data) => ({
      data: create.parse(data ?? {}) as Data,
      relations: {},
    }),
    parsePatch: (data) => update.parse(data) as Data,
  };
};

/**
 * The data a relation gives a link, before it's parsed. What the relation's
 * config sets wins over what the body sent.
 */
export const relationLinkData = (
  relation: Relation,
  link: {
    id: string;
    ids: string[];
    current?: Data;
    sent?: Data;
    context?: Data;
  },
): Data => {
  const { data } = relation;
  return typeof data === 'function'
    ? (data as (link: unknown) => Data)(link)
    : { ...link.sent, ...(data as Data | undefined) };
};

/**
 * Checks the link data a body sends with its relations, so that bad data is
 * refused with the request. The links themselves are written after it, by the
 * relationship processor, where a refusal would reach no one.
 */
export const assertSentLinks = (
  configs: EntityConfigs,
  entityType: EntityType | string,
  relations: Data,
  write: 'create' | 'update',
  access: WriteAccess,
): void => {
  const issues: z.core.$ZodIssue[] = [];
  for (const [field, relation] of Object.entries(
    relationsOf(entityConfigOf(configs, entityType)),
  )) {
    if (!relation.link || relations[field] === undefined) continue;
    const rules = linkRules(configs, entityType, relation.target);
    const { ids, sent } = linksIn(relations[field]);
    for (const id of ids) {
      try {
        if (sent[id]) rules.parsePatch(sent[id], access);
        // Every link of a create is new, so all it lacks is known now, unless
        // the relation computes its data.
        if (write === 'create' && typeof relation.data !== 'function') {
          rules.parseNew(
            relationLinkData(relation, { id, ids, sent: sent[id] }),
            'server',
          );
        }
      } catch (err) {
        if (!(err instanceof z.ZodError)) throw err;
        issues.push(
          ...err.issues.map((issue) => ({
            ...issue,
            path: [field, id, ...issue.path],
          })),
        );
      }
    }
  }
  if (issues.length) throw new z.ZodError(issues);
};
