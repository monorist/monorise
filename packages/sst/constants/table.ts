// Named apart from the indexes they replaced, which projected `updatedAt` too.
// Under the same name, an older replicator still running while a deploy
// replaces them would find no copy to refresh, and skip them all in silence.
// With no index of the name it knows, it fails, and the change is retried.
export const ENTITY_REPLICATION_INDEX = 'ENTITY_REPLICATION_KEYS_INDEX';
export const MUTUAL_REPLICATION_INDEX = 'MUTUAL_REPLICATION_KEYS_INDEX';
