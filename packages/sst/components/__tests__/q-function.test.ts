import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QFunction } from '../q-function';

// Stand-ins for SST's and Pulumi's globals, recording what QFunction creates.
type Created = { kind: string; name: string; args: any; self: any };
let created: Created[] = [];

const record = (kind: string) =>
  class {
    name: string;
    args: any;
    arn: string;
    subscribe = vi.fn();
    nodes: any;
    constructor(name: string, args: any) {
      this.name = name;
      this.args = args;
      this.arn = `arn:${kind}:${name}`;
      this.nodes = { queue: { name: `${name}-physical` } };
      created.push({ kind, name, args, self: this });
    }
  };

const ofKind = (kind: string) => created.filter((c) => c.kind === kind);

const bus = () => ({ subscribe: vi.fn(), subscribeQueue: vi.fn() });

beforeEach(() => {
  created = [];
  Object.assign(globalThis, {
    $app: { name: 'shop', stage: 'dev' },
    sst: {
      aws: {
        Queue: record('queue'),
        Function: record('function'),
      },
    },
    aws: {
      lambda: { FunctionEventInvokeConfig: record('invoke-config') },
      cloudwatch: { MetricAlarm: record('alarm') },
    },
  });
});

const args = { handler: 'src/email.handler' } as any;
const pattern = { pattern: { detailType: ['order-confirmed'] } } as any;

describe('QFunction with queue delivery (the default)', () => {
  it('reads its events from a queue that retries into the DLQ', () => {
    const fn = new QFunction('email', args);

    const [dlq, queue] = ofKind('queue');
    expect(queue.args.dlq).toBe(dlq.self.arn);
    expect(queue.self.subscribe).toHaveBeenCalledWith(
      'arn:function:email-processor',
      expect.objectContaining({
        batch: expect.objectContaining({ partialResponses: true }),
      }),
    );
    expect(ofKind('function')[0].args.link).toEqual([queue.self]);
    expect(ofKind('invoke-config')).toHaveLength(0);
    expect(fn.eventDelivery).toBe('queue');
    expect(fn.queue).toBe(queue.self);
  });

  // Everything a queue stage deploys, so a change to it shows here.
  it('makes the same resources with the same args as before', () => {
    const topic = { arn: 'arn:topic' };
    new QFunction('email', {
      ...args,
      memory: '256 MB',
      visibilityTimeout: '45 seconds',
      maxBatchingWindow: '5 seconds',
      batchSize: 5,
      alarmTopic: topic as any,
      link: [{ name: 'table' }],
    });

    expect(created.map((c) => [c.kind, c.name])).toEqual([
      ['queue', 'email-queue-dlq'],
      ['queue', 'email-queue'],
      ['function', 'email-processor'],
      ['alarm', 'email-dlq-message-alarm'],
    ]);
    const [dlq, queue] = ofKind('queue');
    expect(dlq.args).toEqual({
      transform: { queue: { name: 'shop-dev-email-dlq' } },
    });
    expect(queue.args).toEqual({
      visibilityTimeout: '45 seconds',
      dlq: dlq.self.arn,
      transform: { queue: { name: 'shop-dev-email-queue' } },
    });
    expect(ofKind('function')[0].args).toEqual({
      handler: 'src/email.handler',
      memory: '256 MB',
      name: 'shop-dev-email-processor',
      link: [queue.self, { name: 'table' }],
    });
    expect(queue.self.subscribe).toHaveBeenCalledWith(
      'arn:function:email-processor',
      { batch: { partialResponses: true, window: '5 seconds', size: 5 } },
    );
    expect(ofKind('alarm')[0].args).toMatchObject({
      name: 'shop-dev-email-dlq-alarm',
      dimensions: { QueueName: 'email-queue-dlq-physical' },
      alarmActions: ['arn:topic'],
      okActions: ['arn:topic'],
    });
  });

  it('passes retries on to the function, as before', () => {
    new QFunction('email', { ...args, retries: 1 });

    expect(ofKind('function')[0].args.retries).toBe(1);
    expect(ofKind('invoke-config')).toHaveLength(0);
  });

  it('subscribes its queue to the bus', () => {
    const fn = new QFunction('email', args);
    const b = bus();

    fn.subscribe(b as any, 'email-rule', pattern);

    expect(b.subscribeQueue).toHaveBeenCalledWith(
      'email-rule',
      fn.queue,
      pattern,
    );
    expect(b.subscribe).not.toHaveBeenCalled();
  });
});

// SST doesn't typecheck sst.config.ts, so a wrong value can reach it.
it("refuses an eventDelivery other than 'queue' or 'direct'", () => {
  for (const eventDelivery of ['', 'Direct', 'none']) {
    expect(
      () => new QFunction('email', { ...args, eventDelivery } as any),
    ).toThrow(/QFunction 'email': eventDelivery must be 'queue' or 'direct'/);
  }
  expect(created).toEqual([]);
});

describe('QFunction with direct delivery', () => {
  it('has no queue to poll, only the DLQ', () => {
    const fn = new QFunction('email', { ...args, eventDelivery: 'direct' });

    expect(ofKind('queue').map((q) => q.name)).toEqual(['email-queue-dlq']);
    expect(fn.dlq).toBe(ofKind('queue')[0].self);
    expect(() => fn.queue).toThrow(/eventDelivery 'direct' and no queue/);
  });

  // What SST's transform helper does with a function transform.
  const invokeConfigOf = (functionArgs: any) => {
    const configArgs: any = {
      functionName: 'fn',
      maximumRetryAttempts: functionArgs.retries,
    };
    functionArgs.transform.eventInvokeConfig(configArgs, {}, 'config');
    return configArgs;
  };

  it("retries a failed event twice, then sends it to the DLQ, through the function's own invoke config", () => {
    const fn = new QFunction('email', { ...args, eventDelivery: 'direct' });

    const functionArgs = ofKind('function')[0].args;
    expect(invokeConfigOf(functionArgs)).toEqual({
      functionName: 'fn',
      maximumRetryAttempts: 2,
      destinationConfig: { onFailure: { destination: fn.dlq.arn } },
    });
    // One config only: SST makes it from `retries`.
    expect(ofKind('invoke-config')).toHaveLength(0);
    // Lambda sends to the DLQ with the function's role.
    expect(functionArgs.link).toEqual([fn.dlq]);
  });

  it('applies an eventInvokeConfig transform of your own after its own', () => {
    new QFunction('email', {
      ...args,
      eventDelivery: 'direct',
      retries: 0,
      transform: { eventInvokeConfig: { maximumEventAgeInSeconds: 3600 } },
    });
    new QFunction('sms', {
      ...args,
      eventDelivery: 'direct',
      transform: {
        eventInvokeConfig: (configArgs: any) => {
          configArgs.qualifier = 'live';
          return undefined;
        },
      },
    });

    const [email, sms] = ofKind('function').map((f) => invokeConfigOf(f.args));
    expect(email).toMatchObject({
      maximumRetryAttempts: 0,
      maximumEventAgeInSeconds: 3600,
      destinationConfig: {
        onFailure: { destination: 'arn:queue:email-queue-dlq' },
      },
    });
    expect(sms).toMatchObject({
      qualifier: 'live',
      destinationConfig: {
        onFailure: { destination: 'arn:queue:sms-queue-dlq' },
      },
    });
  });

  it("keeps the function's own links", () => {
    const table = { name: 'table' };
    const fn = new QFunction('email', {
      ...args,
      eventDelivery: 'direct',
      link: [table],
    });

    expect(ofKind('function')[0].args.link).toEqual([fn.dlq, table]);
  });

  it('subscribes the function itself to the bus', () => {
    const fn = new QFunction('email', { ...args, eventDelivery: 'direct' });
    const b = bus();

    fn.subscribe(b as any, 'email-rule', pattern);

    expect(b.subscribe).toHaveBeenCalledWith(
      'email-rule',
      'arn:function:email-processor',
      pattern,
    );
    expect(b.subscribeQueue).not.toHaveBeenCalled();
  });

  it("keeps the function's other transforms", () => {
    const functionTransform = { memorySize: 256 };
    new QFunction('email', {
      ...args,
      eventDelivery: 'direct',
      transform: { function: functionTransform } as any,
    });

    const { transform } = ofKind('function')[0].args;
    expect(transform.function).toBe(functionTransform);
    expect(transform.eventInvokeConfig).toBeTypeOf('function');
  });

  it('exposes its function', () => {
    const fn = new QFunction('email', { ...args, eventDelivery: 'direct' });

    expect(fn.function).toBe(ofKind('function')[0].self);
  });

  it('still alarms on the DLQ', () => {
    new QFunction('email', {
      ...args,
      eventDelivery: 'direct',
      alarmTopic: { arn: 'arn:topic' } as any,
    });

    const [alarm] = ofKind('alarm');
    expect(alarm.args.dimensions.QueueName).toBe('email-queue-dlq-physical');
  });
});
