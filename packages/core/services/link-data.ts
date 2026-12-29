import {
  type AnyEntity,
  type Entity as EntityType,
  type Relation,
  linkSchemas,
} from '@monorise/base';
import * as z from 'zod';
import {
  type EntityConfigs,
  entityConfigOf,
  linkBetween,
  linksIn,
  relationsOf,
} from '../helpers/entity-config';
import { planGuardedChange } from './rule-guard';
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
  /** Whether a link's data can have this key. */
  declares: (key: string) => boolean;
  /** Parses a change to a link's data: only the keys it names. */
  parsePatch: (data: unknown, access: WriteAccess) => Data;
};

const anyData = z.record(z.string(), z.unknown());

/**
 * How the data of the links between two types is checked. `asEntity` is the
 * type the caller asks to store the link as. For two types with a `defineLink`
 * it must be the link's own, or a link could skip the checks its config gives.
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
  if (link && asEntity && asEntity !== link.asEntity) {
    throw new z.ZodError([
      {
        code: 'custom',
        path: ['asEntity'],
        message: `The link between '${a}' and '${b}' isn't stored as '${asEntity}'. Set 'asEntity' in its defineLink`,
        input: asEntity,
      },
    ]);
  }
  const storedAs = link ? link.asEntity : asEntity;
  if (storedAs) {
    const entity = requireEntity(configs, storedAs);
    return {
      asEntity: entity,
      declares: (key) => Object.hasOwn(entity.fields, key),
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
      declares: () => true,
      parseNew: (data) => ({ data: anyData.parse(data ?? {}), relations: {} }),
      parsePatch: (data) => anyData.parse(data),
    };
  }
  const { create, update } = linkSchemas(link);
  return {
    declares: (key) => Object.hasOwn(create.shape, key),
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

/** The `immutable` fields a client sent for a kept link with another value. */
export const immutableIssues = (
  asEntity: AnyEntity,
  sent: Data,
  stored: Data,
): z.core.$ZodIssue[] => {
  const fixed = Object.fromEntries(
    Object.entries(sent).filter(([key]) => asEntity.immutable.includes(key)),
  );
  return planGuardedChange(asEntity, 'update', fixed)
    .issues(stored)
    .filter(
      ({ params }) => params.rule === 'immutable',
    ) as unknown as z.core.$ZodIssue[];
};

/**
 * Checks the link data a body sends with its relations, so that bad data is
 * refused with the request. The links themselves are written after it, by the
 * relationship processor, where a refusal would reach no one.
 *
 * `readLink` gives the stored data of the entity's link to another, if there
 * is one. An update calls it for a link whose data is only valid for a kept
 * one, and for one that's also stored as an entity, whose config has a say.
 */
export const assertSentLinks = async (
  configs: EntityConfigs,
  entityType: EntityType | string,
  relations: Data,
  write: 'create' | 'update',
  access: WriteAccess,
  readLink?: (target: string, id: string) => Promise<Data | undefined>,
): Promise<void> => {
  const issues: z.core.$ZodIssue[] = [];
  const checkLink = async (field: string, relation: Relation, id: string) => {
    const rules = linkRules(configs, entityType, relation.target);
    const { ids, sent } = linksIn(relations[field]);
    const own = sent[id];
    if (own) rules.parsePatch(own, access);

    // What a function makes of the link is only known when it's written.
    const data =
      typeof relation.data === 'function'
        ? undefined
        : relationLinkData(relation, { id, ids, sent: own });
    let refusal: z.ZodError | undefined;
    try {
      if (data) rules.parseNew(data, 'server');
    } catch (err) {
      if (!(err instanceof z.ZodError)) throw err;
      refusal = err;
    }
    if (write === 'create') {
      if (refusal) throw refusal;
      return;
    }

    const { asEntity } = rules;
    if (!readLink || (!refusal && !(asEntity && own))) return;
    const stored = await readLink(relation.target, id);
    if (!stored) {
      if (refusal) throw refusal;
      return;
    }
    if (!asEntity) return;
    const found = [
      ...(own && access === 'client'
        ? immutableIssues(asEntity, own, stored)
        : []),
      ...(data
        ? planGuardedChange(asEntity, 'update', data, {
            allowImmutable: true,
          }).issues(stored)
        : []),
    ];
    if (found.length) {
      throw new z.ZodError(found as unknown as z.core.$ZodIssue[]);
    }
  };

  await Promise.all(
    Object.entries(relationsOf(entityConfigOf(configs, entityType))).flatMap(
      ([field, relation]) =>
        relations[field] === undefined
          ? []
          : linksIn(relations[field]).ids.map((id) =>
              checkLink(field, relation, id).catch((err) => {
                if (!(err instanceof z.ZodError)) throw err;
                issues.push(
                  ...err.issues.map((issue) => ({
                    ...issue,
                    path: [field, id, ...issue.path],
                  })),
                );
              }),
            ),
    ),
  );
  if (issues.length) throw new z.ZodError(issues);
};
