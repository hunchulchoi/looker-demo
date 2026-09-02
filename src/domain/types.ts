export type SourceDataType = 'sales' | 'production' | 'discounts';

export interface SourceRecord<T> {
  id: string;
  storeId: string;
  createdAt: string;
  updatedAt: string;
  status: string;
  payload: T;
}

export interface SourcePage<T> {
  items: SourceRecord<T>[];
  nextCursor: string | null;
}

export interface SaleItem {
  productId: string;
  quantity: number;
  unitPrice: number;
  amount: number;
}

export type SaleAdjustmentKind =
  | 'cancellation'
  | 'partial_refund'
  | 'negative_adjustment';

export interface SalePayload {
  orderNumber: string;
  paymentMethod: 'card' | 'cash' | 'mobile' | 'voucher';
  items: SaleItem[];
  grossAmount: number;
  discountAmount: number;
  netAmount: number;
  originalSaleId?: string;
  adjustmentKind?: SaleAdjustmentKind;
}

export interface ProductionPayload {
  productId: string;
  plannedQuantity: number;
  actualQuantity: number;
  wasteQuantity: number;
  wasteReason: string;
  unitCost: number;
}

export type DiscountType = 'fixed' | 'percentage' | 'promotion';

export interface DiscountPayload {
  saleId: string;
  type: DiscountType;
  amount: number;
}

export interface GeneratedData {
  sales: SourceRecord<SalePayload>[];
  production: SourceRecord<ProductionPayload>[];
  discounts: SourceRecord<DiscountPayload>[];
}
