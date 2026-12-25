import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';

export type {
  WhereOperator,
  WhereClause,
  WhereConditions,
} from '@monorise/base';
import type { WhereConditions } from '@monorise/base';

export function buildConditionExpression(where: WhereConditions): {
  ConditionExpression: string;
  ExpressionAttributeNames: Record<string, string>;
  ExpressionAttributeValues: Record<string, AttributeValue>;
} {
  const conditions: string[] = ['attribute_exists(PK)'];
  const expressionAttributeNames: Record<string, string> = { '#data': 'data' };
  const expressionAttributeValues: Record<string, unknown> = {};

  for (const [field, clause] of Object.entries(where)) {
    // A clause that comes out undefined checks nothing. Its name isn't kept,
    // since DynamoDB refuses an attribute name that no expression uses.
    if (clause === null || clause === undefined) continue;

    // Numbered, not named after the field: `status` with `$eq` and a field
    // called `status_eq` would share a value, and DynamoDB refuses a
    // placeholder with a character such as `-`.
    const index = Object.keys(expressionAttributeNames).length - 1;
    const namePlaceholder = `#where${index}`;
    const valPlaceholder = `:where${index}`;
    expressionAttributeNames[namePlaceholder] = field;
    const fieldRef = `#data.${namePlaceholder}`;
    const conditionCount = conditions.length;

    // Bare value — treat as $eq
    if (typeof clause !== 'object') {
      expressionAttributeValues[valPlaceholder] = clause;
      conditions.push(`${fieldRef} = ${valPlaceholder}`);
      continue;
    }

    const op = clause as Record<string, unknown>;
    // An operator compared with undefined checks nothing meaningful, and
    // DynamoDB can't store undefined: refuse it as an invalid condition.
    const operand = (key: string) => {
      const value = op[key];
      if (value === undefined) {
        throw new StandardError(
          StandardErrorCode.INVALID_CONDITION,
          `The condition on '${field}' compares it with undefined`,
        );
      }
      return value;
    };

    if ('$eq' in op) {
      expressionAttributeValues[valPlaceholder] = operand('$eq');
      conditions.push(`${fieldRef} = ${valPlaceholder}`);
    } else if ('$ne' in op) {
      expressionAttributeValues[valPlaceholder] = operand('$ne');
      conditions.push(`${fieldRef} <> ${valPlaceholder}`);
    } else if ('$gt' in op) {
      expressionAttributeValues[valPlaceholder] = operand('$gt');
      conditions.push(`${fieldRef} > ${valPlaceholder}`);
    } else if ('$lt' in op) {
      expressionAttributeValues[valPlaceholder] = operand('$lt');
      conditions.push(`${fieldRef} < ${valPlaceholder}`);
    } else if ('$gte' in op) {
      expressionAttributeValues[valPlaceholder] = operand('$gte');
      conditions.push(`${fieldRef} >= ${valPlaceholder}`);
    } else if ('$lte' in op) {
      expressionAttributeValues[valPlaceholder] = operand('$lte');
      conditions.push(`${fieldRef} <= ${valPlaceholder}`);
    } else if ('$exists' in op) {
      if (op.$exists) {
        conditions.push(`attribute_exists(${fieldRef})`);
      } else {
        conditions.push(`attribute_not_exists(${fieldRef})`);
      }
    } else if ('$beginsWith' in op) {
      expressionAttributeValues[valPlaceholder] = operand('$beginsWith');
      conditions.push(`begins_with(${fieldRef}, ${valPlaceholder})`);
    }

    // No operator this builder knows, such as a typo or an array: refused,
    // rather than writing with the clause left out.
    if (conditions.length === conditionCount) {
      throw new StandardError(
        StandardErrorCode.INVALID_CONDITION,
        `Condition on '${field}' has no known operator`,
      );
    }
  }

  return {
    ConditionExpression: conditions.join(' AND '),
    ExpressionAttributeNames: expressionAttributeNames,
    ExpressionAttributeValues: marshall(expressionAttributeValues),
  };
}
