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

describe('QFunction with direct delivery', () => {
  it('has no queue to poll, only the DLQ', () => {
    const fn = new QFunction('email', { ...args, eventDelivery: 'direct' });

    expect(ofKind('queue').map((q) => q.name)).toEqual(['email-queue-dlq']);
    expect(fn.dlq).toBe(ofKind('queue')[0].self);
    expect(() => fn.queue).toThrow(/eventDelivery 'direct' and no queue/);
  });

  it('retries a failed event twice, then sends it to the DLQ', () => {
    const fn = new QFunction('email', { ...args, eventDelivery: 'direct' });

    const [config] = ofKind('invoke-config');
    expect(config.args).toEqual({
      functionName: ofKind('function')[0].self.name,
      maximumRetryAttempts: 2,
      destinationConfig: { onFailure: { destination: fn.dlq.arn } },
    });
    // Lambda sends to the DLQ with the function's role.
    expect(ofKind('function')[0].args.link).toEqual([fn.dlq]);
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

  it('takes retries for its own invoke config, so SST makes no second one', () => {
    const fn = new QFunction('email', {
      ...args,
      eventDelivery: 'direct',
      retries: 0,
    });

    expect(ofKind('invoke-config')[0].args.maximumRetryAttempts).toBe(0);
    expect(ofKind('function')[0].args).not.toHaveProperty('retries');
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
