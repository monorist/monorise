// One function's entry: only the analytics materialization and its client.
import { handler } from '../processors/analytics-materialization-processor';

export const createAnalyticsMaterializationHandler = handler;
