import {
  type AnyEntity,
  type Entity as EntityType,
  type MutualField,
  mutualSchemas,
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
  /** The type each mutual is also stored as an entity of, if any. */
  asEntity?: AnyEntity;
  /**
   * Parses a new mutual's data, defaults filled in. `mutuals` are those of
   * the entity it's also stored as.
   */
  parseNew: (
    data: unknown,
    access: WriteAccess,
  ) => { data: Data; relations: Data };
  /** Whether a mutual's data can have this key. */
  declares: (key: string) => boolean;
  /** Parses a change to a mutual's data: only the keys it names. */
  parsePatch: (data: unknown, access: WriteAccess) => Data;
};

const anyData = z.record(z.string(), z.unknown());

/**
 * How the data of the mutuals between two types is checked. `asEntity` is the
 * type the caller asks to store the mutual as, which must be the one in the
 * pair's `defineMutual`: later changes to the mutual are checked by that alone.
 *
 * Two types with no `defineMutual` between them take any data, unchecked.
 */
export const linkRules = (
  configs: EntityConfigs,
  a: EntityType | string,
  b: EntityType | string,
  asEntity?: EntityType | string,
): LinkRules => {
  const link = linkBetween(configs, a, b);
  if (asEntity && asEntity !== link?.asEntity) {
    throw new z.ZodError([
      {
        code: 'custom',
        path: ['asEntity'],
        message: `The mutual between '${a}' and '${b}' isn't stored as '${asEntity}'. Set 'asEntity' in a defineMutual between them`,
        input: asEntity,
      },
    ]);
  }
  if (link?.asEntity) {
    const entity = requireEntity(configs, link.asEntity);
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
              message: `'${relation}' can't be changed through the mutual`,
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
  const { create, update } = mutualSchemas(link);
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
 * The data a mutual field gives a mutual, before it's parsed. What the mutual field's
 * config sets wins over what the body sent.
 */
export const relationLinkData = (
  relation: MutualField,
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

/** The `immutable` fields a client sent for a kept mutual with another value. */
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
 * Checks the mutual data a body sends with its mutual fields, so that bad data is
 * refused with the request. The mutuals themselves are written after it, by the
 * relationship processor, where a refusal would reach no one.
 *
 * `readLink` gives the stored data of the entity's link to another, if there
 * is one. An update calls it for a mutual whose data is only valid for a kept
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
  const checkLink = async (
    field: string,
    relation: MutualField,
    id: string,
  ) => {
    const rules = linkRules(configs, entityType, relation.target);
    const { ids, sent } = linksIn(relations[field]);
    const own = sent[id];
    if (own) rules.parsePatch(own, access);

    // What a function makes of the mutual is only known when it's written.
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
