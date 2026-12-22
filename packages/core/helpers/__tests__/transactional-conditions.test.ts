import type { Entity } from '@monorise/base';
import { describe, expect, it } from 'vitest';
import { transactional as tx } from '../transactional';

// The server-side copy of the React builder: both emit the same wire format.
const WALLET = 'wallet' as unknown as Entity;

describe('transactional: named conditions', () => {
  it('takes a condition with args on an update', () => {
    expect(
      tx.updateEntity(WALLET, 'w1', {
        status: 'open',
        $condition: { name: 'unchangedSince', args: { version: 3 } },
      }),
    ).toEqual({
      operation: 'updateEntity',
      entityType: WALLET,
      entityId: 'w1',
      payload: { status: 'open' },
      condition: { name: 'unchangedSince', args: { version: 3 } },
    });
  });

  it("takes an adjustment's condition in its options", () => {
    expect(
      tx.adjustEntity(
        WALLET,
        'w1',
        { credits: 2 },
        { condition: { name: 'spend', args: { version: 1 } } },
      ),
    ).toEqual({
      operation: 'adjustEntity',
      entityType: WALLET,
      entityId: 'w1',
      adjustments: { credits: 2 },
      condition: { name: 'spend', args: { version: 1 } },
    });
    expect(
      tx.adjustEntity(WALLET, 'w1', { credits: 2 }, { condition: 'withdraw' })
        .condition,
    ).toBe('withdraw');
  });

  it('still reads a $condition among the amounts', () => {
    const adjustments = {
      credits: 2,
      $condition: 'withdraw',
    } as unknown as Record<string, number>;
    expect(tx.adjustEntity(WALLET, 'w1', adjustments)).toEqual({
      operation: 'adjustEntity',
      entityType: WALLET,
      entityId: 'w1',
      adjustments: { credits: 2 },
      condition: 'withdraw',
    });
  });

  it('leaves the condition out when there is none', () => {
    expect(tx.adjustEntity(WALLET, 'w1', { credits: 2 })).toEqual({
      operation: 'adjustEntity',
      entityType: WALLET,
      entityId: 'w1',
      adjustments: { credits: 2 },
    });
  });
});
