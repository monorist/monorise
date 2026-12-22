import { describe, expect, it } from 'vitest';
import { checkWebSocketEntityTypes } from '../websocket-entity-types';

describe('checkWebSocketEntityTypes', () => {
  it('warns when webSocket is on without entityTypes, naming the component', () => {
    const { warning } = checkWebSocketEntityTypes('core', undefined);

    expect(warning).toContain('[monorise] core');
    expect(warning).toContain('webSocket.entityTypes');
    expect(warning).toContain('every write in the table');
  });

  it('says nothing when entityTypes lists types', () => {
    expect(checkWebSocketEntityTypes('core', ['channel'])).toEqual({});
  });

  it('refuses an empty list, which would broadcast nothing', () => {
    expect(() => checkWebSocketEntityTypes('core', [])).toThrow(
      /webSocket\.entityTypes is empty/,
    );
  });
});
