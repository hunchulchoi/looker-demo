import type {
  DiscountPayload,
  GeneratedData,
  ProductionPayload,
  SaleAdjustmentKind,
  SalePayload,
  SourceRecord,
} from '../domain/types.js';
import { CATEGORIES, PRODUCTS, STORES, type Product } from './catalog.js';

type Random = () => number;

function seedNumber(seed: string): number {
  let value = 2166136261;
  for (const character of seed) {
    value ^= character.charCodeAt(0);
    value = Math.imul(value, 16777619);
  }
  return value >>> 0;
}

function createRandom(seed: string): Random {
  let state = seedNumber(seed) || 1;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function isoAt(date: Date, hour: number, minute: number): string {
  const timestamp = new Date(date);
  timestamp.setUTCHours(hour, minute, 0, 0);
  return timestamp.toISOString();
}

function addMinutes(iso: string, minutes: number): string {
  return new Date(new Date(iso).getTime() + minutes * 60_000).toISOString();
}

function padded(value: number): string {
  return value.toString().padStart(6, '0');
}

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll('-', '');
}

function dayOrdinal(date: Date): number {
  return Math.floor(date.getTime() / (24 * 60 * 60 * 1_000));
}

function timestampKey(date: Date): string {
  return date.toISOString().replaceAll(/\D/g, '');
}

function saleItems(random: Random, product: Product) {
  const quantity = 1 + Math.floor(random() * 3);
  return [{ productId: product.id, quantity, unitPrice: product.unitPrice, amount: quantity * product.unitPrice }];
}

function createSale(
  id: string,
  storeId: string,
  createdAt: string,
  items: SalePayload['items'],
  discountAmount: number,
  paymentMethod: SalePayload['paymentMethod'],
): SourceRecord<SalePayload> {
  const grossAmount = items.reduce((sum, item) => sum + item.amount, 0);
  return {
    id,
    storeId,
    createdAt,
    updatedAt: createdAt,
    status: 'completed',
    payload: {
      orderNumber: `ORD-${id.toUpperCase()}`,
      paymentMethod,
      items,
      grossAmount,
      discountAmount,
      netAmount: grossAmount - discountAmount,
    },
  };
}

function createAdjustment(
  original: SourceRecord<SalePayload>,
  kind: SaleAdjustmentKind,
  index: number,
): SourceRecord<SalePayload> {
  const originalNet = original.payload.netAmount;
  const amount =
    kind === 'cancellation'
      ? originalNet
      : kind === 'partial_refund'
        ? Math.max(1, Math.floor(originalNet * 0.4))
        : Math.min(originalNet, 1000);
  const createdAt = addMinutes(original.updatedAt, 5 + (index % 4));

  return {
    id: `${original.id}-${kind}`,
    storeId: original.storeId,
    createdAt,
    updatedAt: addMinutes(createdAt, 1),
    status: kind === 'cancellation' ? 'cancelled' : 'adjusted',
    payload: {
      orderNumber: `ADJ-${original.payload.orderNumber}`,
      paymentMethod: original.payload.paymentMethod,
      items: [],
      grossAmount: -amount,
      discountAmount: 0,
      netAmount: -amount,
      originalSaleId: original.id,
      adjustmentKind: kind,
    },
  };
}

function adjustmentKindFor(saleIndex: number): SaleAdjustmentKind | undefined {
  if (saleIndex % 17 === 0) return 'cancellation';
  if (saleIndex % 19 === 0) return 'partial_refund';
  if (saleIndex % 23 === 0) return 'negative_adjustment';
  return undefined;
}

function appendProduction(
  records: SourceRecord<ProductionPayload>[],
  day: Date,
  random: Random,
): void {
  const sourceDay = dayKey(day);
  const ordinal = dayOrdinal(day);
  for (const store of STORES) {
    for (const [categoryIndex, category] of CATEGORIES.entries()) {
      const product = PRODUCTS[categoryIndex * 5 + ((ordinal + categoryIndex) % 5)];
      const plannedQuantity = 18 + Math.floor(store.weight * 9) + Math.floor(random() * 8);
      const wasteQuantity = Math.floor(random() * 3);
      const actualQuantity = plannedQuantity - wasteQuantity + Math.floor(random() * 3);
      const createdAt = isoAt(day, 4 + categoryIndex, 0);
      const wasteReasons = ['overproduction', 'quality', 'expiration', 'handling'];
      records.push({
        id: `production-${sourceDay}-${store.id}-${category.id}`,
        storeId: store.id,
        createdAt,
        updatedAt: addMinutes(createdAt, 30),
        status: 'completed',
        payload: {
          productId: product.id,
          plannedQuantity,
          actualQuantity,
          wasteQuantity,
          wasteReason: wasteQuantity === 0 ? 'none' : wasteReasons[(ordinal + categoryIndex) % wasteReasons.length],
          unitCost: Math.max(1, Math.round(product.unitPrice * 0.35)),
        },
      });
    }
  }
}

function appendSales(
  data: GeneratedData,
  day: Date,
  random: Random,
): void {
  const sourceDay = dayKey(day);
  const ordinal = dayOrdinal(day);
  const isWeekend = day.getUTCDay() === 0 || day.getUTCDay() === 6;
  const paymentMethods: SalePayload['paymentMethod'][] = ['card', 'cash', 'mobile', 'voucher'];
  let saleIndex = 0;
  for (const [storeIndex, store] of STORES.entries()) {
    const count = 3 + Math.round(store.weight * 2) + (isWeekend ? 2 : 0);
    for (let orderIndex = 0; orderIndex < count; orderIndex += 1) {
      const product = PRODUCTS[(ordinal * 7 + storeIndex * 3 + orderIndex) % PRODUCTS.length];
      const hour = 8 + ((orderIndex * 3 + storeIndex) % 12);
      const createdAt = isoAt(day, hour, Math.floor(random() * 60));
      const items = saleItems(random, product);
      const grossAmount = items[0].amount;
      const discountAmount = saleIndex % 3 === 0 ? Math.floor(grossAmount * 0.1) : 0;
      const sale = createSale(
        `sale-${sourceDay}-${storeIndex}-${padded(orderIndex)}`,
        store.id,
        createdAt,
        items,
        discountAmount,
        paymentMethods[(saleIndex + storeIndex) % paymentMethods.length],
      );
      data.sales.push(sale);
      if (discountAmount > 0) {
        data.discounts.push({
          id: `discount-${sale.id}`,
          storeId: store.id,
          createdAt: sale.createdAt,
          updatedAt: sale.updatedAt,
          status: 'applied',
          payload: {
            saleId: sale.id,
            type: saleIndex % 9 === 0 ? 'promotion' : saleIndex % 2 === 0 ? 'fixed' : 'percentage',
            amount: discountAmount,
          },
        });
      }
      const adjustmentKind = adjustmentKindFor(saleIndex);
      if (adjustmentKind) data.sales.push(createAdjustment(sale, adjustmentKind, saleIndex));
      saleIndex += 1;
    }
  }
}

function emptyData(): GeneratedData {
  return { sales: [], production: [], discounts: [] };
}

export function generateInitialData(seed: string, now: Date, days: number): GeneratedData {
  const data = emptyData();
  const start = new Date(now);
  start.setUTCDate(start.getUTCDate() - days);
  start.setUTCHours(0, 0, 0, 0);

  for (let dayIndex = 0; dayIndex < days; dayIndex += 1) {
    const day = new Date(start);
    day.setUTCDate(day.getUTCDate() + dayIndex);
    const random = createRandom(`${seed}:${dayKey(day)}`);
    appendProduction(data.production, day, random);
    appendSales(data, day, random);
  }
  return data;
}

export function generateTick(seed: string, now: Date, sequence: number): GeneratedData {
  const data = emptyData();
  const random = createRandom(`${seed}:${sequence}`);
  const store = STORES[sequence % STORES.length];
  const product = PRODUCTS[Math.floor(random() * PRODUCTS.length)];
  const createdAt = now.toISOString();
  const sourceId = `${timestampKey(now)}-${padded(sequence)}`;
  const sale = createSale(
    `tick-sale-${sourceId}`,
    store.id,
    createdAt,
    saleItems(random, product),
    0,
    (['card', 'cash', 'mobile', 'voucher'] as const)[sequence % 4],
  );
  data.sales.push(sale);
  data.production.push({
    id: `tick-production-${sourceId}`,
    storeId: store.id,
    createdAt,
    updatedAt: createdAt,
    status: 'completed',
    payload: {
      productId: product.id,
      plannedQuantity: 10,
      actualQuantity: 10,
      wasteQuantity: 0,
      wasteReason: 'none',
      unitCost: Math.max(1, Math.round(product.unitPrice * 0.35)),
    },
  });
  return data;
}
