/** Where a stage's analytics resources live, as ARNs name it. */
export type AwsScope = { partition: string; region: string; account: string };

const glue = ({ partition, region, account }: AwsScope, path: string) =>
  `arn:${partition}:glue:${region}:${account}:${path}`;

/** The one workgroup the analytics functions run their queries in. */
export const workgroupArn = (
  { partition, region, account }: AwsScope,
  workgroup: string,
) => `arn:${partition}:athena:${region}:${account}:workgroup/${workgroup}`;

/**
 * The databases a query may look up. Glue authorizes each lookup on the catalog
 * as well, and Athena looks up `default` before any query.
 */
export const databaseArns = (scope: AwsScope, databases: string[]) => [
  glue(scope, 'catalog'),
  ...['default', ...databases].map((name) => glue(scope, `database/${name}`)),
];

/** The databases' tables, with what Glue authorizes a call on them on. */
export const tableArns = (scope: AwsScope, databases: string[]) => [
  glue(scope, 'catalog'),
  ...databases.flatMap((name) => [
    glue(scope, `database/${name}`),
    glue(scope, `table/${name}/*`),
  ]),
];
