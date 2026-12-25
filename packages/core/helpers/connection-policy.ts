import {
  type ApiKeyPolicies,
  type ApiKeyPolicyEntityConfig,
  type CompiledApiKeyPolicy,
  compileApiKeyPolicy,
  validateApiKeyPolicies,
} from '@monorise/base';
import { maskRecord } from '../middlewares/mask';

type PolicyConfig = {
  EntityConfig: object;
  ApiKeyPolicies?: ApiKeyPolicies;
};

/** What a named policy grants, or undefined when it can't be relied on. */
export type PolicyLookup = (name: string) => CompiledApiKeyPolicy | undefined;

const lookups = new WeakMap<object, PolicyLookup>();

/**
 * Finds the project's API key policies by name, for WebSocket connections. As
 * for API keys, no policy is usable while any of them is invalid.
 */
export const policyLookup = ({
  EntityConfig,
  ApiKeyPolicies: policies,
}: PolicyConfig): PolicyLookup => {
  if (!policies) return () => undefined;
  let lookup = lookups.get(policies);
  if (!lookup) {
    const valid = !validateApiKeyPolicies(
      policies,
      EntityConfig as Record<string, ApiKeyPolicyEntityConfig>,
    ).length;
    const compiled = new Map<string, CompiledApiKeyPolicy>();
    lookup = (name) => {
      if (!valid || !Object.prototype.hasOwnProperty.call(policies, name)) {
        return undefined;
      }
      let access = compiled.get(name);
      if (!access) {
        access = compileApiKeyPolicy(name, policies[name]);
        compiled.set(name, access);
      }
      return access;
    };
    lookups.set(policies, lookup);
  }
  return lookup;
};

type ChangePayload = {
  entityType?: string;
  byEntityType?: string;
  mutualEntityType?: string;
  data?: Record<string, unknown>;
};

/**
 * An entity or relationship event as a connection under `access` may see it,
 * with the fields the policy can't read left out. Undefined when it can't read
 * the entity type, or that direction of the relationship, at all.
 */
export const maskChange = <T extends { payload: unknown }>(
  message: T,
  access: CompiledApiKeyPolicy | undefined,
): T | undefined => {
  const payload = message.payload as ChangePayload;
  const { entityType, byEntityType, mutualEntityType } = payload;
  const read =
    byEntityType && mutualEntityType
      ? access?.mutual(byEntityType, mutualEntityType)?.read
      : entityType && access?.entity(entityType).read;
  if (!access || !read) return undefined;
  if (!payload.data) return message;
  return {
    ...message,
    payload: { ...payload, data: maskRecord(payload.data, access) },
  };
};
