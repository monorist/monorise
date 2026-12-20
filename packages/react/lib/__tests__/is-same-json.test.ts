import { describe, expect, it } from 'vitest';
import { isSameJson } from '../utils';

describe('isSameJson', () => {
  it('compares plain objects and arrays by content', () => {
    expect(
      isSameJson({ a: 1, b: [1, { c: 'x' }] }, { b: [1, { c: 'x' }], a: 1 }),
    ).toBe(true);
    expect(isSameJson({ a: 1 }, { a: 2 })).toBe(false);
    expect(isSameJson({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(isSameJson([1, 2], [2, 1])).toBe(false);
    expect(isSameJson([], {})).toBe(false);
  });

  it('compares other objects, such as dates, by identity', () => {
    const date = new Date('2026-12-19T00:00:00.000Z');
    expect(isSameJson({ at: date }, { at: date })).toBe(true);
    expect(
      isSameJson({ at: date }, { at: new Date('2026-12-20T00:00:00.000Z') }),
    ).toBe(false);
  });

  it('handles null and missing values', () => {
    expect(isSameJson(null, null)).toBe(true);
    expect(isSameJson(null, {})).toBe(false);
    expect(isSameJson(undefined, {})).toBe(false);
  });
});
