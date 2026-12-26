type DurationMinutes =
  | `${number} second`
  | `${number} seconds`
  | `${number} minute`
  | `${number} minutes`;

// AWS's limits on a queue's and a function's name.
const QUEUE_NAME_MAX = 80;
const FUNCTION_NAME_MAX = 64;

/**
 * `<app>-<stage>-<id>-<suffix>`, as Core names its resources. Undefined when
 * AWS wouldn't accept it, too long or with other characters, so SST
 * generates the name instead.
 */
const defaultName = (id: string, suffix: string, max: number) => {
  const name = `${$app.name}-${$app.stage}-${id}-${suffix}`;
  return name.length <= max && /^[A-Za-z0-9_-]+$/.test(name)
    ? name
    : undefined;
};

/**
 * How a bus's events reach a function.
 *
 * - `queue`: through an SQS queue, which absorbs bursts, hands the function
 *   batches of messages, and retries a failed message twice, a visibility
 *   timeout apart (30 seconds for Core's processors), before moving it to the
 *   dead-letter queue. Lambda polls the queue even while it's empty, and SQS
 *   bills every poll, so each queue costs money on a stage nobody is using.
 * - `direct`: EventBridge invokes the function with one event at a time.
 *   There is no queue to poll, so an idle stage costs nothing for it. Lambda
 *   retries a failed event twice, a minute and then two minutes later, then
 *   sends it to the dead-letter queue.
 */
export type EventDelivery = 'queue' | 'direct';

/**
 * `value`, or `queue` when it's left out. Throws on anything else: SST
 * doesn't typecheck `sst.config.ts`, and a value read two ways could name a
 * direct rule as a queue's, which EventBridge would take as the same rule.
 */
export const checkEventDelivery = (
  value: EventDelivery | undefined,
  owner: string,
): EventDelivery => {
  if (value === undefined) return 'queue';
  if (value === 'queue' || value === 'direct') return value;
  throw new Error(
    `[monorise] ${owner}: eventDelivery must be 'queue' or 'direct', not ${JSON.stringify(value)}.`,
  );
};

interface QFunctionArgs extends sst.aws.FunctionArgs {
  /**
   * How the bus's events reach the function: `queue` (the default) or
   * `direct`. See {@link EventDelivery}. `visibilityTimeout`,
   * `maxBatchingWindow`, `batchSize` and `queueName` apply only to `queue`.
   * With `direct`, `retries` (0 to 2, default 2) is how many times Lambda
   * retries a failed event before sending it to the dead-letter queue, and a
   * `role` of your own needs `sqs:SendMessage` on the dead-letter queue.
   */
  eventDelivery?: EventDelivery;
  visibilityTimeout?: sst.aws.QueueArgs['visibilityTimeout'];
  maxBatchingWindow?: DurationMinutes;
  batchSize?: number;
  alarmTopic?: sst.aws.SnsTopic;
  /** The SQS queue's name. Defaults to `<app>-<stage>-<id>-queue`. */
  queueName?: string;
  /** The dead-letter queue's name. Defaults to `<app>-<stage>-<id>-dlq`. */
  dlqName?: string;
}

export class QFunction {
  public readonly id: string;
  public readonly eventDelivery: EventDelivery;
  public readonly dlq: sst.aws.Queue;
  private readonly mainQueue?: sst.aws.Queue;
  /**
   * The function that processes the events. With `eventDelivery: 'direct'`,
   * another source that invokes it asynchronously with EventBridge events,
   * such as a rule on another bus, gets the same retries and dead-letter
   * queue.
   */
  public readonly function: sst.aws.Function;

  /**
   * The SQS queue the function reads. A QFunction with
   * `eventDelivery: 'direct'` has none: subscribe it to a bus with
   * `subscribe`, which works with either delivery.
   */
  public get queue(): sst.aws.Queue {
    if (!this.mainQueue) {
      throw new Error(
        `[monorise] QFunction '${this.id}' has eventDelivery 'direct' and no queue. Subscribe it with its subscribe(bus, name, args) instead of bus.subscribeQueue.`,
      );
    }
    return this.mainQueue;
  }

  constructor(id: string, args: QFunctionArgs) {
    this.id = id;

    const {
      eventDelivery: requestedDelivery,
      visibilityTimeout,
      maxBatchingWindow,
      batchSize,
      alarmTopic,
      queueName = defaultName(id, 'queue', QUEUE_NAME_MAX),
      dlqName = defaultName(id, 'dlq', QUEUE_NAME_MAX),
      link,
      ...functionArgs
    } = args;
    // Checked before anything is created.
    const eventDelivery = checkEventDelivery(
      requestedDelivery,
      `QFunction '${id}'`,
    );

    this.dlq = new sst.aws.Queue(`${id}-queue-dlq`, {
      ...(dlqName ? { transform: { queue: { name: dlqName } } } : {}),
    });

    this.eventDelivery = eventDelivery;
    if (eventDelivery === 'queue') {
      this.mainQueue = new sst.aws.Queue(`${id}-queue`, {
        visibilityTimeout,
        dlq: this.dlq.arn,
        ...(queueName ? { transform: { queue: { name: queueName } } } : {}),
      });
    }

    // Delivered directly, Lambda sends a failed event to the dead-letter
    // queue itself, with the function's role, so the function links it.
    const ownQueue = this.mainQueue ?? this.dlq;
    this.function = new sst.aws.Function(`${id}-processor`, {
      ...functionArgs,
      ...(this.mainQueue ? {} : this.directDeliveryArgs(functionArgs)),
      name:
        functionArgs.name ?? defaultName(id, 'processor', FUNCTION_NAME_MAX),
      link: (link as any[])?.length
        ? [ownQueue, ...(link as any[])]
        : [ownQueue],
    });

    this.mainQueue?.subscribe(this.function.arn, {
      batch: {
        partialResponses: true,
        window: maxBatchingWindow,
        size: batchSize,
      },
    });

    if (alarmTopic) {
      const dlqMessageAlarm = new aws.cloudwatch.MetricAlarm(
        `${id}-dlq-message-alarm`,
        {
          // Named after its queue, so it sorts next to it.
          name: dlqName
            ? `${dlqName}-alarm`
            : `${$app.name}-${$app.stage}-${id}-dlq-alarm`,
          comparisonOperator: 'GreaterThanOrEqualToThreshold',
          evaluationPeriods: 1,
          metricName: 'ApproximateNumberOfMessagesVisible',
          namespace: 'AWS/SQS',
          period: 60,
          statistic: 'Sum',
          threshold: 1,
          // SQS stops reporting on a queue nothing has touched for hours, even
          // with messages in it: the alarm stays as it was, rather than say OK.
          treatMissingData: 'ignore',
          dimensions: {
            QueueName: this.dlq.nodes.queue.name,
          },
          alarmDescription:
            'Alarm when there is at least one message in the DLQ.',
          // Actions to take when the alarm changes to ALARM state.
          alarmActions: [alarmTopic.arn],
          // Actions to take when the alarm changes to OK state.
          okActions: [alarmTopic.arn],
        },
      );
    }
  }

  /**
   * EventBridge invokes a directly delivered function asynchronously: Lambda
   * retries a failed event, by default twice, a minute and then two minutes
   * later, then sends it, with the error, to the dead-letter queue. That's
   * set on the function's own invoke config, which SST makes from `retries`,
   * so the function never has two configs that could overwrite each other.
   * A stage switching delivery creates, updates or deletes that one config
   * with `retries`, and a `transform.eventInvokeConfig` of your own still
   * applies after it.
   */
  private directDeliveryArgs(
    functionArgs: sst.aws.FunctionArgs,
  ): Partial<sst.aws.FunctionArgs> {
    const own = functionArgs.transform?.eventInvokeConfig;
    return {
      retries: functionArgs.retries ?? 2,
      transform: {
        ...functionArgs.transform,
        eventInvokeConfig: (configArgs, opts, name) => {
          configArgs.destinationConfig = {
            onFailure: { destination: this.dlq.arn },
          };
          if (typeof own === 'function') own(configArgs, opts, name);
          else Object.assign(configArgs, own);
          return undefined;
        },
      },
    };
  }

  /**
   * Sends the bus's events that match `args.pattern` to the function: into
   * its queue, or, with `eventDelivery: 'direct'`, straight to the function.
   *
   * If you name the rule (`args.transform.rule.name`), give each delivery its
   * own name. A stage switching delivery creates its new rule before it
   * removes the old one, and EventBridge treats a rule with the same name as
   * the same rule.
   */
  public subscribe(
    bus: sst.aws.Bus,
    name: string,
    args?: sst.aws.BusSubscriberArgs,
  ):
    | ReturnType<sst.aws.Bus['subscribeQueue']>
    | ReturnType<sst.aws.Bus['subscribe']> {
    return this.mainQueue
      ? bus.subscribeQueue(name, this.mainQueue, args)
      : bus.subscribe(name, this.function.arn, args);
  }
}
