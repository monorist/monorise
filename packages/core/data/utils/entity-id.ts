import { StandardError, StandardErrorCode } from '../../errors/standard-error';

// `#` separates the parts of a table key. The others don't survive a request's
// path: API Gateway decodes it before Core does. A lone `%` would, but whether it
// does depends on what follows it, so none is taken in a new ID.
const UNREADABLE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: URL parsing drops them
  /[/\\?#%\u0000-\u001f]| $|^\.\.?$/;

/** Refuses an ID that no route could read, update or delete the entity by. */
export const assertEntityId = (entityId: string) => {
  if (UNREADABLE.test(entityId)) {
    throw new StandardError(
      StandardErrorCode.INVALID_ENTITY_ID,
      "An entityId can't contain / \\ ? # % or a control character, end in a space, or be '.' or '..'",
    );
  }
};
