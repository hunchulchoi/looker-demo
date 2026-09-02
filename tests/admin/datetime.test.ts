import { describe, expect, it } from 'vitest';

import { parseAdminDateTime } from '../../src/admin/datetime.js';

describe('admin KST datetime parsing', () => {
  it('interprets datetime-local values as Asia/Seoul regardless of process timezone', () => {
    expect(parseAdminDateTime('2026-09-01T09:30')).toBe('2026-09-01T00:30:00.000Z');
    expect(parseAdminDateTime('2026-01-01T00:00:15')).toBe('2025-12-31T15:00:15.000Z');
  });

  it('preserves timestamps that already include an explicit offset', () => {
    expect(parseAdminDateTime('2026-09-01T09:30:00+09:00')).toBe('2026-09-01T00:30:00.000Z');
    expect(parseAdminDateTime('2026-09-01T00:30:00Z')).toBe('2026-09-01T00:30:00.000Z');
  });

  it('rejects impossible calendar dates and ambiguous formats', () => {
    expect(parseAdminDateTime('2026-02-30T10:00')).toBeUndefined();
    expect(parseAdminDateTime('09/01/2026 10:00')).toBeUndefined();
  });
});
