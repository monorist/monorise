import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { MonoriseCore } from '../monorise-core';

// Stand-ins for SST's and Pulumi's globals. Every resource records how it
// was made; its properties are placeholders and its method calls are
// recorded, so Core can run without Pulumi.
type Made = { kind: string; name: string; args: any; opts?: any };
type Call = { kind: string; name: string; method: string; args: any[] };
let made: Made[] = [];
let calls: Call[] = [];

const placeholder = (kind: string, name: string, path: string): any =>
  new Proxy(() => {}, {
    get: (_target, prop) => {
      if (prop === Symbol.toPrimitive || prop === 'toString') return () => path;
      if (prop === 'then') return undefined;
      return placeholder(kind, name, `${path}.${String(prop)}`);
    },
    apply: (_target, _this, args) => {
      calls.push({ kind, name, method: path.split('.').pop() ?? '', args });
      return placeholder(kind, name, `${path}()`);
    },
  });

const namespace = (prefix: string): any =>
  new Proxy(
    {},
    {
      get: (_target, prop) => {
        const path = `${prefix}.${String(prop)}`;
        if (typeof prop === 'string' && /^[A-Z]/.test(prop)) {
          return function Resource(name: string, args: any, opts?: any) {
            made.push({ kind: path, name, args, opts });
            return placeholder(path, name, `${path}:${name}`);
          };
        }
        return namespace(path);
      },
    },
  );

beforeEach(() => {
  made = [];
  calls = [];
  Object.assign(globalThis, {
    $app: { name: 'shop', stage: 'dev' },
    sst: namespace('sst'),
    aws: namespace('aws'),
  });
});

const busCalls = (method: string) =>
  calls.filter((c) => c.kind === 'sst.aws.Bus' && c.method === method);
const madeNamed = (kind: string) =>
  made.filter((m) => m.kind === kind).map((m) => m.name);

describe('MonoriseCore event delivery', () => {
  it('subscribes queues by default, under the names it always had', () => {
    const core = new MonoriseCore('core');

    expect(core.eventDelivery).toBe('queue');
    expect(
      busCalls('subscribeQueue').map(({ args: [name, , args] }) => [
        name,
        args.transform.rule.name,
      ]),
    ).toEqual([
      ['core-mutual-queue-rule', 'shop-dev-core-mutual-rule'],
      ['core-tag-queue-rule', 'shop-dev-core-tag-rule'],
      ['core-tree-queue-rule', 'shop-dev-core-tree-rule'],
    ]);
    expect(busCalls('subscribe')).toHaveLength(0);
    expect(madeNamed('sst.aws.Queue')).toEqual(
      expect.arrayContaining(['mutual-queue', 'tag-queue', 'tree-queue']),
    );
    expect(madeNamed('aws.lambda.FunctionEventInvokeConfig')).toEqual([]);
    for (const m of made.filter((m) => m.name.endsWith('-processor'))) {
      expect(m.args).not.toHaveProperty('retries');
      expect(m.args).not.toHaveProperty('transform');
    }
  });

  it('still routes tree events under the name they had before', () => {
    new MonoriseCore('core');

    const tree = busCalls('subscribeQueue').find(
      ({ args: [name] }) => name === 'core-tree-queue-rule',
    );
    expect(tree?.args[2].pattern.detailType).toEqual([
      'entity-mutual-processed',
      'tree-relationship-sync',
      'prejoin-relationship-sync',
    ]);
  });

  it("refuses an eventDelivery other than 'queue' or 'direct'", () => {
    expect(
      () => new MonoriseCore('core', { eventDelivery: 'Direct' as any }),
    ).toThrow(/MonoriseCore 'core': eventDelivery must be 'queue' or 'direct'/);
  });

  it("with 'direct', subscribes the processors themselves, under rules of their own", () => {
    const core = new MonoriseCore('core', { eventDelivery: 'direct' });

    expect(core.eventDelivery).toBe('direct');
    expect(
      busCalls('subscribe').map(({ args: [name, , args] }) => [
        name,
        args.transform.rule.name,
      ]),
    ).toEqual([
      ['core-mutual-queue-rule', 'shop-dev-core-mutual-direct'],
      ['core-tag-queue-rule', 'shop-dev-core-tag-direct'],
      ['core-tree-queue-rule', 'shop-dev-core-tree-direct'],
    ]);
    expect(busCalls('subscribeQueue')).toHaveLength(0);

    const queues = madeNamed('sst.aws.Queue');
    expect(queues).not.toEqual(expect.arrayContaining(['mutual-queue']));
    expect(queues).toEqual(
      expect.arrayContaining([
        'mutual-queue-dlq',
        'tag-queue-dlq',
        'tree-queue-dlq',
      ]),
    );
    // Each processor retries through its own invoke config.
    const processors = made.filter(
      (m) => m.kind === 'sst.aws.Function' && m.name.endsWith('-processor'),
    );
    expect(processors.map((m) => [m.name, m.args.retries])).toEqual([
      ['mutual-processor', 2],
      ['tag-processor', 2],
      ['tree-processor', 2],
    ]);
    for (const { args } of processors) {
      expect(args.transform.eventInvokeConfig).toBeTypeOf('function');
    }
  });
});

describe("MonoriseCore's replicator", () => {
  const subscription = () => {
    new MonoriseCore('core');
    const call = calls.find(
      (c) =>
        c.kind === 'sst.aws.Dynamo' &&
        c.method === 'subscribe' &&
        c.args[0] === 'core-core-replicator',
    );
    return call?.args[2];
  };

  it('has Lambda retry the records the handler reports as failed', () => {
    const mapping = subscription().transform.eventSourceMapping;

    // Without it Lambda ignores batchItemFailures and skips those records.
    expect(mapping.functionResponseTypes).toEqual(['ReportBatchItemFailures']);
    expect(mapping.maximumRetryAttempts).toBe(10);
    expect(mapping.destinationConfig.onFailure.destinationArn).toBeDefined();
  });

  it('is invoked only for canonical rows, whatever happened to them', () => {
    // No eventName: inserts update the search index, and removes delete copies.
    expect(subscription().filters).toEqual([
      { dynamodb: { Keys: { SK: { S: [{ prefix: '#METADATA#' }] } } } },
    ]);
  });
});

describe("MonoriseCore's WebSocket broadcast", () => {
  const withWebSocket = (args: object = {}) =>
    new MonoriseCore('core', {
      webSocket: { enabled: true, entityTypes: ['chat'] },
      ...args,
    } as never);
  const subscription = () => {
    const call = calls.find(
      (c) =>
        c.kind === 'sst.aws.Dynamo' &&
        c.method === 'subscribe' &&
        c.args[0] === 'core-ws-broadcast',
    );
    return { fn: call?.args[1], args: call?.args[2] };
  };

  // A change the function couldn't send after its client's retries was
  // logged and dropped, for every connection.
  it('has Lambda retry the records the handler reports as failed, briefly', () => {
    withWebSocket();
    const { fn, args } = subscription();
    const mapping = args.transform.eventSourceMapping;

    // Without it Lambda ignores batchItemFailures and skips those records.
    expect(mapping.functionResponseTypes).toEqual(['ReportBatchItemFailures']);
    expect(mapping.bisectBatchOnFunctionError).toBe(true);
    // A stuck record holds up its shard's broadcasts, so not for long.
    expect(mapping.maximumRetryAttempts).toBe(3);
    expect(mapping.maximumRecordAgeInSeconds).toBe(300);
    expect(`${mapping.destinationConfig.onFailure.destinationArn}`).toBe(
      'sst.aws.Queue:core-ws-broadcast-dlq.arn',
    );
    expect(mapping.startingPosition).toBe('LATEST');
    // Lambda needs to send to the queue.
    expect(fn.link.map(String)).toContain(
      'sst.aws.Queue:core-ws-broadcast-dlq',
    );
    const queue = made.find((m) => m.name === 'core-ws-broadcast-dlq');
    expect(queue?.args.transform.queue).toEqual({
      name: 'shop-dev-core-ws-broadcast-dlq',
      // Nothing replays a message, so it's kept a day, not SQS's 4.
      messageRetentionSeconds: 86400,
    });
  });

  it("leaves the replicator's retries as they are", () => {
    withWebSocket();
    const call = calls.find((c) => c.args[0] === 'core-core-replicator');
    const mapping = call?.args[2].transform.eventSourceMapping;
    expect(mapping.maximumRetryAttempts).toBe(10);
    expect(mapping).not.toHaveProperty('maximumRecordAgeInSeconds');
  });

  // Nobody empties the queue, so an alarm on the messages in it would stay
  // on, and say nothing of the next change dropped.
  it('alarms on each message sent to its dead-letter queue, and clears after', () => {
    withWebSocket();
    const alarm = made.find(
      (m) => m.args?.name === 'shop-dev-core-ws-broadcast-dlq-alarm',
    );
    expect(alarm?.args).toMatchObject({
      namespace: 'AWS/SQS',
      metricName: 'NumberOfMessagesSent',
      statistic: 'Sum',
      period: 60,
      evaluationPeriods: 1,
      threshold: 1,
      comparisonOperator: 'GreaterThanOrEqualToThreshold',
      treatMissingData: 'notBreaching',
    });
    expect(`${alarm?.args.dimensions.QueueName}`).toBe(
      'sst.aws.Queue:core-ws-broadcast-dlq.nodes.queue.name',
    );
    expect(alarm?.args.okActions.map(String)).toEqual(
      alarm?.args.alarmActions.map(String),
    );
  });

  it('has no alarm with `alarms: false`', () => {
    withWebSocket({ alarms: false });
    expect(made.filter((m) => m.kind === 'aws.cloudwatch.MetricAlarm')).toEqual(
      [],
    );
  });

  it('makes no broadcast queue without WebSocket', () => {
    new MonoriseCore('core');
    expect(
      made.find((m) => m.name === 'core-ws-broadcast-dlq'),
    ).toBeUndefined();
  });
});

describe("MonoriseCore's dead-letter queue alarms", () => {
  const alarmNames = () =>
    made
      .filter(
        (m) =>
          m.kind === 'aws.cloudwatch.MetricAlarm' &&
          m.args.metricName === 'ApproximateNumberOfMessagesVisible',
      )
      .map((m) => m.args.name);

  it('cover every queue, the replicator included', () => {
    new MonoriseCore('core');

    expect(alarmNames().sort()).toEqual([
      'shop-dev-core-mutual-dlq-alarm',
      'shop-dev-core-replicator-dlq-alarm',
      'shop-dev-core-tag-dlq-alarm',
      'shop-dev-core-tree-dlq-alarm',
    ]);
    const { args } = made.find(
      (m) => m.args.name === 'shop-dev-core-replicator-dlq-alarm',
    ) as Made;
    expect(`${args.dimensions.QueueName}`).toBe(
      'sst.aws.Queue:core-core-replicator-dlq.nodes.queue.name',
    );
    expect(`${args.alarmActions[0]}`).toBe(
      'sst.aws.SnsTopic:core-monorise-dlq-alarm-topic.arn',
    );
    expect(args.threshold).toBe(1);
  });

  it("say when they clear, but a queue's not when its metric pauses", () => {
    new MonoriseCore('core');

    const alarms = made.filter((m) => m.kind === 'aws.cloudwatch.MetricAlarm');
    expect(alarms.length).toBeGreaterThan(4);
    for (const { args } of alarms) {
      expect(args.okActions.map(String)).toEqual(args.alarmActions.map(String));
      // A queue nobody touches stops reporting, with its messages still in it.
      expect(args.treatMissingData).toBe(
        args.metricName === 'ApproximateNumberOfMessagesVisible'
          ? 'ignore'
          : 'notBreaching',
      );
    }
  });

  it('are left out with `alarms: false`', () => {
    new MonoriseCore('core', { alarms: false });
    expect(alarmNames()).toEqual([]);
  });
});

describe("MonoriseCore's tag rule", () => {
  it.each([
    ['queue', 'subscribeQueue'],
    ['direct', 'subscribe'],
  ] as const)(
    'with %s delivery, skips only events that say their type has no tags',
    (eventDelivery, method) => {
      new MonoriseCore('core', { eventDelivery });

      const patterns = Object.fromEntries(
        busCalls(method).map(({ args: [name, , args] }) => [
          name,
          args.pattern.detail,
        ]),
      );
      expect(patterns).toEqual({
        'core-mutual-queue-rule': undefined,
        'core-tag-queue-rule': { hasTags: [true, { exists: false }] },
        'core-tree-queue-rule': undefined,
      });
    },
  );

  it.each([
    ['queue', 'subscribeQueue'],
    ['direct', 'subscribe'],
  ] as const)(
    'with %s delivery, takes created, updated and upserted entities',
    (eventDelivery, method) => {
      new MonoriseCore('core', { eventDelivery });

      const tagRule = busCalls(method).find(
        ({ args: [name] }) => name === 'core-tag-queue-rule',
      );
      expect(tagRule?.args[2].pattern.detailType).toEqual([
        'entity-created',
        'entity-updated',
        'entity-upserted',
      ]);
    },
  );
});

// Each function's handler is its own generated entry, so its bundle carries
// only what it runs, not every handler in handle.ts.
describe("MonoriseCore's function handlers", () => {
  const handlers = (value: unknown, found: string[] = []): string[] => {
    if (typeof value === 'string' && value.includes('.monorise/')) {
      found.push(value);
    } else if (value && typeof value === 'object') {
      for (const inner of Object.values(value)) handlers(inner, found);
    }
    return found;
  };

  it('points each function at its own entry in .monorise/handlers', () => {
    new MonoriseCore('core', {
      webSocket: { enabled: true, entityTypes: ['chat'] },
    } as never);

    // Functions made directly, and those an API or WebSocket route makes.
    const all = [
      ...made.flatMap((m) => handlers(m.args)),
      ...calls.flatMap((c) => handlers(c.args)),
    ];
    const names = all.map((h) => h.replace(/^.*\.monorise\//, ''));
    for (const name of names) {
      expect(name).toMatch(/^handlers\/[a-z-]+\.handler$/);
    }
    for (const fn of [
      'app',
      'mutual',
      'tag',
      'tree',
      'replication',
      'ws-connect',
      'ws-disconnect',
      'ws-default',
      'ws-broadcast',
    ]) {
      expect(names).toContain(`handlers/${fn}.handler`);
    }
  });
});

describe('MonoriseCore table', () => {
  // An index is written whenever an attribute it projects changes. With only
  // keys, refreshing a copy's data doesn't write it.
  it('projects only keys into the replication indexes', () => {
    new MonoriseCore('core');

    const table = made.find((m) => m.kind === 'sst.aws.Dynamo');
    const indexes = table?.args.globalIndexes;
    // Not the names of the indexes these replaced: an older replicator must
    // fail on them, not find nothing to refresh.
    expect(Object.keys(indexes)).toEqual([
      'ENTITY_REPLICATION_KEYS_INDEX',
      'MUTUAL_REPLICATION_KEYS_INDEX',
    ]);
    for (const index of Object.values<any>(indexes)) {
      expect(index.projection).toBe('keys-only');
    }
  });
});

describe('MonoriseCore search reindex', () => {
  const coreWithManifest = (entities?: Record<string, string>) => {
    const configRoot = mkdtempSync(join(tmpdir(), 'monorise-core-'));
    try {
      mkdirSync(join(configRoot, '.monorise'));
      if (entities) {
        writeFileSync(
          join(configRoot, '.monorise', 'search-manifest.json'),
          JSON.stringify({ version: 1, entities }),
        );
      }
      return new MonoriseCore('core', { configRoot });
    } finally {
      rmSync(configRoot, { recursive: true });
    }
  };
  const launch = () =>
    made.find((m) => m.name === 'core-search-reindex-launch');
  const alarm = 'core-search-reindex-errors';

  it('starts only once the replicator is updated', () => {
    const core = coreWithManifest({ member: 'hash' });

    expect(launch()?.opts.dependsOn).toContain(core.table.replicator);
    expect(madeNamed('aws.cloudwatch.MetricAlarm')).toContain(alarm);
  });

  it('stays when no entity uses search, to delete an earlier index', () => {
    coreWithManifest({});

    expect(JSON.parse(launch()?.args.input)).toEqual({
      action: 'start',
      entities: {},
    });
    expect(madeNamed('aws.cloudwatch.MetricAlarm')).not.toContain(alarm);
  });

  it('is left out without a manifest', () => {
    coreWithManifest();
    expect(launch()).toBeUndefined();
  });
});
