type Names = { workgroup: string; database: string };

const glue = (path: string) => `arn:aws:glue:*:*:${path}`;

/** The one workgroup the analytics functions run their queries in. */
export const workgroupArn = ({ workgroup }: Pick<Names, 'workgroup'>) =>
  `arn:aws:athena:*:*:workgroup/${workgroup}`;

/**
 * The databases a query may look up. Glue authorizes each lookup on the catalog
 * as well, and Athena looks up `default` before any query.
 */
export const databaseArns = ({ database }: Pick<Names, 'database'>) => [
  glue('catalog'),
  glue('database/default'),
  glue(`database/${database}`),
];

/** The tables of the analytics database, with what Glue authorizes them on. */
export const tableArns = ({ database }: Pick<Names, 'database'>) => [
  glue('catalog'),
  glue(`database/${database}`),
  glue(`table/${database}/*`),
];
