import type { Entity } from '@monorise/base';
import type { SQSBatchItemFailure } from 'aws-lambda';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import {
  type ProcessorEvent,
  deliveredRecords,
  parseSQSBusEvent,
  reportFailures,
} from '../helpers/event';
import type { DependencyContainer } from '../services/DependencyContainer';
import { forLog } from '../helpers/debug';

type EventDetailBody = {
  entityType: Entity;
  entityId?: string;
  entityPayload: Record<string, any>;
  options: {
    createAndUpdateDatetime?: string;
    mutualId?: string;
  };
};

export const handler =
  (container: DependencyContainer) => async (ev: ProcessorEvent) => {
    const { entityService } = container;
    const batchItemFailures: SQSBatchItemFailure[] = [];

    for (const record of deliveredRecords(ev)) {
      const errorContext: Record<string, unknown> = {};
      const body = parseSQSBusEvent<EventDetailBody>(record.body);
      const { detail } = body;
      const { entityType, entityId, entityPayload, options } = detail;
      errorContext.body = body;

      try {
        if (!entityType) {
          continue;
        }

        await entityService.createEntity({
          entityType,
          entityId,
          entityPayload,
          options,
        });
      } catch (err) {
        console.error(
          '=====CREATE_ENTITY_PROCESSOR_ERROR=====',
          forLog(err),
          JSON.stringify(forLog({ errorContext }), null, 2),
        );

        // Not retried: an invalid entity type or ID fails again, and EVENT_NOT_SENT
        // means the entity was saved and publishEvent logged the lost event,
        // so a retry would create the entity a second time.
        if (
          err instanceof StandardError &&
          (err.code === StandardErrorCode.INVALID_ENTITY_TYPE ||
            err.code === StandardErrorCode.INVALID_ENTITY_ID ||
            err.code === StandardErrorCode.EVENT_NOT_SENT)
        ) {
          continue;
        }

        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }

    return reportFailures(ev, batchItemFailures);
  };
