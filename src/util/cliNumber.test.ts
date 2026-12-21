import { describe, expect, it } from 'vitest';
import { MAX_TIMER_MS, parsePositiveInt } from './cliNumber.ts';

describe('parsePositiveInt', () => {
  it.each([
    ['1', 1],
    ['40000', 40_000],
    ['4294967295', MAX_TIMER_MS],
  ])('accepts %s', (raw, expected) => {
    expect(parsePositiveInt(raw)).toBe(expected);
  });

  it.each([
    '0',
    '-1',
    '1.5',
    '40000abc',
    '1e999',
    '1e3',
    '0x10',
    '4294967296',
    '',
    ' 12',
  ])('rejects %j', (raw) => {
    expect(parsePositiveInt(raw)).toBeUndefined();
  });
});
