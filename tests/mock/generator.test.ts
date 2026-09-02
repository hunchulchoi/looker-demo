import { describe, expect, it } from 'vitest';

import { CATEGORIES, PRODUCTS, STORES } from '../../src/mock/catalog.js';
import { generateInitialData, generateTick } from '../../src/mock/generator.js';

describe('mock data generator', () => {
  it('generates reproducible linked records', () => {
    const now = new Date('2026-09-01T00:00:00Z');
    const first = generateInitialData('fixed', now, 2);
    const second = generateInitialData('fixed', now, 2);

    expect(first).toEqual(second);
    expect(first.sales.length).toBeGreaterThan(0);
    expect(
      first.discounts.every((discount) =>
        first.sales.some((sale) => sale.id === discount.payload.saleId),
      ),
    ).toBe(true);
  });

  it('uses the fixed five-store, four-category, twenty-product catalogue', () => {
    expect(STORES).toHaveLength(5);
    expect(CATEGORIES).toHaveLength(4);
    expect(PRODUCTS).toHaveLength(20);
    expect(new Set(PRODUCTS.map((product) => product.categoryId)).size).toBe(4);
  });

  it('creates UTC records with integer won amounts and original-sale adjustments', () => {
    const data = generateInitialData(
      'fixed',
      new Date('2026-09-01T00:00:00Z'),
      14,
    );
    const adjustments = data.sales.filter(
      (sale) => sale.payload.originalSaleId !== undefined,
    );

    expect(data.sales.every((sale) => sale.createdAt.endsWith('Z'))).toBe(true);
    expect(data.production.every((record) => record.updatedAt.endsWith('Z'))).toBe(
      true,
    );
    expect(data.sales.every((sale) => Number.isInteger(sale.payload.netAmount))).toBe(
      true,
    );
    expect(adjustments.length).toBeGreaterThan(0);
    expect(
      adjustments.every((sale) =>
        data.sales.some((original) => original.id === sale.payload.originalSaleId),
      ),
    ).toBe(true);
    expect(
      new Set(adjustments.map((sale) => sale.payload.adjustmentKind)).size,
    ).toBe(3);
  });

  it('applies at most one adjustment to an original sale and preserves its net-total invariant', () => {
    const data = generateInitialData(
      'adjustment-invariant',
      new Date('2026-09-01T00:00:00Z'),
      2,
    );
    const originals = data.sales.filter(
      (sale) => sale.payload.originalSaleId === undefined,
    );
    const adjustments = data.sales.filter(
      (sale) => sale.payload.originalSaleId !== undefined,
    );
    const adjustmentsByOriginal = new Map<string, (typeof adjustments)[number]>();

    for (const adjustment of adjustments) {
      const originalSaleId = adjustment.payload.originalSaleId!;
      expect(adjustmentsByOriginal.has(originalSaleId)).toBe(false);
      adjustmentsByOriginal.set(originalSaleId, adjustment);
    }

    const expectedNetTotal = originals.reduce((total, original) => {
      const adjustment = adjustmentsByOriginal.get(original.id);
      if (!adjustment) return total + original.payload.netAmount;
      if (adjustment.payload.adjustmentKind === 'cancellation') return total;
      return total + original.payload.netAmount + adjustment.payload.netAmount;
    }, 0);

    expect(data.sales.reduce((total, sale) => total + sale.payload.netAmount, 0)).toBe(
      expectedNetTotal,
    );
  });

  it('generates deterministic tick data at the supplied UTC timestamp', () => {
    const tick = generateTick(
      'fixed',
      new Date('2026-09-01T12:34:56Z'),
      7,
    );

    expect(tick).toEqual(
      generateTick('fixed', new Date('2026-09-01T12:34:56Z'), 7),
    );
    expect(tick.sales.every((sale) => sale.createdAt === '2026-09-01T12:34:56.000Z')).toBe(
      true,
    );
    expect(tick.sales.every((sale) => sale.updatedAt === sale.createdAt)).toBe(true);
  });

  it('does not reuse source IDs when a restarted generator repeats its sequence', () => {
    const beforeRestart = generateTick(
      'fixed',
      new Date('2026-09-01T12:34:56Z'),
      1,
    );
    const afterRestart = generateTick(
      'fixed',
      new Date('2026-09-02T12:34:56Z'),
      1,
    );

    expect(afterRestart.sales[0].id).not.toBe(beforeRestart.sales[0].id);
    expect(afterRestart.production[0].id).not.toBe(beforeRestart.production[0].id);
  });

  it('preserves overlapping daily source records and adds a new day when source time advances', () => {
    const first = generateInitialData('fixed', new Date('2026-09-01T00:00:00Z'), 2);
    const advanced = generateInitialData('fixed', new Date('2026-09-02T00:00:00Z'), 2);
    const firstById = new Map(first.sales.map((record) => [record.id, record]));
    const overlap = advanced.sales.filter((record) => firstById.has(record.id));

    expect(overlap.length).toBeGreaterThan(0);
    expect(overlap.every((record) => JSON.stringify(record) === JSON.stringify(firstById.get(record.id)))).toBe(true);
    expect(advanced.sales.some((record) => !firstById.has(record.id))).toBe(true);
  });

  it('emits mapped payment methods and production waste cost dimensions used by dashboards', () => {
    const data = generateInitialData('dashboard-dimensions', new Date('2026-09-07T00:00:00Z'), 7);
    const originalSales = data.sales.filter((sale) => sale.payload.originalSaleId === undefined);

    expect(new Set(originalSales.map((sale) => sale.payload.paymentMethod)).size).toBeGreaterThan(1);
    expect(originalSales.every((sale) => typeof sale.payload.paymentMethod === 'string')).toBe(true);
    expect(new Set(data.production.map((record) => record.payload.wasteReason)).size).toBeGreaterThan(1);
    expect(data.production.every((record) =>
      Number.isInteger(record.payload.unitCost) && record.payload.unitCost > 0,
    )).toBe(true);
  });

  it('generates a distinct weekend sales volume instead of repeating weekday counts', () => {
    const data = generateInitialData('weekday-weekend-volume', new Date('2026-09-07T00:00:00Z'), 7);
    const counts = new Map<string, number>();
    for (const sale of data.sales.filter((record) => record.payload.originalSaleId === undefined)) {
      const day = sale.createdAt.slice(0, 10);
      counts.set(day, (counts.get(day) ?? 0) + 1);
    }
    const weekdays: number[] = [];
    const weekends: number[] = [];
    for (const [day, count] of counts) {
      const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
      (weekday === 0 || weekday === 6 ? weekends : weekdays).push(count);
    }

    expect(new Set(weekdays)).toEqual(new Set([weekdays[0]]));
    expect(new Set(weekends)).toEqual(new Set([weekends[0]]));
    expect(weekends[0]).not.toBe(weekdays[0]);
  });
});
