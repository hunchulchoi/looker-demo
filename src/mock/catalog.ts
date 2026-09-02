export interface Store {
  id: string;
  name: string;
  weight: number;
}

export interface Category {
  id: string;
  name: string;
}

export interface Product {
  id: string;
  name: string;
  categoryId: string;
  unitPrice: number;
}

export const STORES: readonly Store[] = [
  { id: 'store-gangnam', name: '강남점', weight: 1.4 },
  { id: 'store-hongdae', name: '홍대점', weight: 1.2 },
  { id: 'store-jamsil', name: '잠실점', weight: 1.1 },
  { id: 'store-yeouido', name: '여의도점', weight: 0.9 },
  { id: 'store-seongsu', name: '성수점', weight: 0.8 },
];

export const CATEGORIES: readonly Category[] = [
  { id: 'coffee', name: '커피' },
  { id: 'beverage', name: '음료' },
  { id: 'bakery', name: '베이커리' },
  { id: 'meal', name: '식사' },
];

export const PRODUCTS: readonly Product[] = CATEGORIES.flatMap((category, categoryIndex) =>
  Array.from({ length: 5 }, (_, productIndex) => ({
    id: `${category.id}-${productIndex + 1}`,
    name: `${category.name} 상품 ${productIndex + 1}`,
    categoryId: category.id,
    unitPrice: 2500 + categoryIndex * 1500 + productIndex * 500,
  })),
);
