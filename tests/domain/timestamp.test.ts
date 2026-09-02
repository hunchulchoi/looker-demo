import { describe, expect, it } from 'vitest';

import { isIsoDateTimeWithOffset } from '../../src/domain/timestamp.js';

describe('source timestamp contract', () => {
  it.each([
    '2026-09-01T00:00:00Z',
    '2026-09-01T00:00:00.123Z',
    '2026-09-01T09:00:00+09:00',
    '2026-09-01T09:00:00-04:30',
  ])('accepts a complete ISO date-time with an explicit offset: %s', (value) => {
    expect(isIsoDateTimeWithOffset(value)).toBe(true);
  });

  it.each([
    '2026-09-01',
    '2026-09-01T00:00:00',
    'September 1, 2026 00:00 UTC',
    '2026-02-30T00:00:00Z',
    '2026-09-01T24:00:00Z',
    '2026-09-01T00:00:00+24:00',
    '2026-09-01T00:00:00+09:60',
  ])('rejects an ambiguous or invalid source timestamp: %s', (value) => {
    expect(isIsoDateTimeWithOffset(value)).toBe(false);
  });

  it('rejects non-string values', () => {
    expect(isIsoDateTimeWithOffset(undefined)).toBe(false);
    expect(isIsoDateTimeWithOffset(1_787_872_400_000)).toBe(false);
  });
});
