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
});
