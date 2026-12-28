import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';

function flattenObject(
  obj: Record<string, unknown>,
  parentKey = '',
  result: Record<string, unknown> = {},
  level = 1,
  opts?: {
    maxLevel?: number;
  },
): Record<string, unknown> {
  const MAX_LEVEL = opts?.maxLevel ?? 2;

  for (const key in obj) {
    if (obj.hasOwnProperty(key)) {
      const propName = parentKey ? `${parentKey}.${key}` : key;
      if (
        typeof obj[key] === 'object' &&
        obj[key] !== null &&
        !Array.isArray(obj[key]) &&
        level < MAX_LEVEL
      ) {
        flattenObject(
          obj[key] as Record<string, unknown>,
          propName,
          result,
          level + 1,
          opts,
        );
      } else {
        result[propName] = obj[key];
      }
    }
  }
  return result;
}

export abstract class Repository {
  toUpdate(
    parsedUpdateData: Record<string, unknown>,
    opts?: {
      // to limit the partial update depth for an object
      // in some scenario, we have to ensure the object to be written must be an object instead of undefined/null
      // eg, writing to data.cover.name must ensure data.cover is an object already else we will get error
      maxLevel?: number;
    },
  ): {
    UpdateExpression: string;
    ExpressionAttributeNames: Record<string, string>;
    ExpressionAttributeValues: Record<string, AttributeValue>;
  } {
    const flattenedData = flattenObject(parsedUpdateData, '', {}, 1, opts);

    let updateExpression = '';
    const expressionAttributeNames: Record<string, string> = {};
    const expressionAttributeValues: Record<string, unknown> = {};
    const fieldPlaceholders = new Map<string, string>();

    for (const key in flattenedData) {
      // Undefined means "leave it as it is": DynamoDB can't store it.
      if (flattenedData[key] === undefined) continue;
      if (updateExpression.length > 0) {
        updateExpression += ', ';
      }
      // An attribute of Core's own keeps its name, which conditions refer to.
      // A field in one is numbered: it could be named like another
      // placeholder, or have a character that DynamoDB refuses in one. The
      // prefix keeps clear of names a caller's own condition may use.
      const [attribute, ...fields] = key.split('.');
      expressionAttributeNames[`#${attribute}`] = attribute;
      const path = [`#${attribute}`];
      for (const field of fields) {
        if (!fieldPlaceholders.has(field)) {
          fieldPlaceholders.set(field, `#mr_f${fieldPlaceholders.size}`);
        }
        const placeholder = fieldPlaceholders.get(field) as string;
        expressionAttributeNames[placeholder] = field;
        path.push(placeholder);
      }
      const valuePlaceholder = fields.length
        ? `:mr_v${Object.keys(expressionAttributeValues).length}`
        : `:${attribute}`;

      updateExpression += `${path.join('.')} = ${valuePlaceholder}`;

      expressionAttributeValues[valuePlaceholder] = flattenedData[key];
    }

    updateExpression = `SET ${updateExpression}`;

    const updateAttributes = {
      UpdateExpression: updateExpression,
      ExpressionAttributeNames: {
        ...expressionAttributeNames,
      },
      ExpressionAttributeValues: {
        // A value nested deeper than the flattening keeps its undefined keys
        // out, the same way.
        ...marshall(expressionAttributeValues, { removeUndefinedValues: true }),
      },
    };

    return updateAttributes;
  }

  toAdjustUpdate(
    adjustments: Record<string, number>,
    /** What a field that isn't stored starts from. 0 when left out. */
    startOf: (field: string) => number = () => 0,
    prefix = 'data',
  ): {
    UpdateExpression: string;
    ExpressionAttributeNames: Record<string, string>;
    ExpressionAttributeValues: Record<string, AttributeValue>;
  } {
    const parts: string[] = [];
    const expressionAttributeNames: Record<string, string> = {};
    const expressionAttributeValues: Record<string, unknown> = {};

    expressionAttributeNames[`#${prefix}`] = prefix;

    for (const [index, field] of Object.keys(adjustments).entries()) {
      // Numbered, not named after the field: a field called `zero` or
      // `updatedAt` would take the place of another value of the update.
      const namePlaceholder = `#f${index}`;
      const valuePlaceholder = `:f${index}`;
      const start = `:s${index}`;
      const fieldExpr = `if_not_exists(#${prefix}.${namePlaceholder}, ${start})`;

      parts.push(
        `#${prefix}.${namePlaceholder} = ${fieldExpr} + ${valuePlaceholder}`,
      );

      expressionAttributeNames[namePlaceholder] = field;
      expressionAttributeValues[valuePlaceholder] = adjustments[field];

      expressionAttributeValues[start] = startOf(field);
    }

    return {
      UpdateExpression: `SET ${parts.join(', ')}`,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: marshall(expressionAttributeValues),
    };
  }
}
