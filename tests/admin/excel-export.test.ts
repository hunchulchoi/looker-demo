import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';

import { ExcelExportService, ExcelExportTooLargeError } from '../../src/admin/excel-export.js';

describe('ExcelExportService', () => {
  it('exports dashboard-equivalent views in one styled workbook and neutralizes formulas', async () => {
    const client = new FakeClient({
      v_overview_daily: [{ date: '2026-09-01', store_name: '=WEBSERVICE("bad")', category: '커피', net_sales: '12000' }],
      v_sales_daily: [{ date: '2026-09-01', store_name: '강남점', product_name: '+CMD', category: '커피', payment_method: '카드', gross_sales: '15000', discount_amount: '3000', net_sales: '12000', transaction_count: '2', quantity: '3', average_transaction_value: '6000' }],
      v_production_daily: [{ date: '2026-09-01', store_name: '강남점', product_name: '원두', category: '커피', waste_reason: '@위험', planned_quantity: '10', produced_quantity: '9', waste_quantity: '1', defective_quantity: '0', production_achievement_rate: '90', waste_rate: '10', estimated_loss_amount: '2500' }],
      v_discounts_daily: [{ date: '2026-09-01', store_name: '강남점', product_name: '원두', category: '커피', discount_type: '-프로모션', discount_amount: '3000', gross_sales: '15000', net_sales: '12000', discounted_transaction_count: '2', discount_rate: '20' }],
    });
    const service = new ExcelExportService({ connect: async () => client });

    const result = await service.generate({
      from: '2026-09-01', to: '2026-09-02', storeId: 'store-gangnam', category: '커피', type: 'all',
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(result.buffer);

    expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual(['요약', '매출', '생산', '할인']);
    expect(workbook.getWorksheet('요약')?.getCell('B2').value).toBe("'=WEBSERVICE(\"bad\")");
    expect(workbook.getWorksheet('매출')?.getCell('C2').value).toBe("'+CMD");
    expect(workbook.getWorksheet('생산')?.getCell('E2').value).toBe("'@위험");
    expect(workbook.getWorksheet('할인')?.getCell('E2').value).toBe("'-프로모션");
    expect(workbook.getWorksheet('매출')?.getCell('F2').value).toBe(15000);
    expect(result.rowCounts).toEqual({ overview: 1, sales: 1, production: 1, discounts: 1 });
    expect(client.calls[0]?.sql).toMatch(/BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/i);
    expect(client.calls.filter(({ sql }) => /FROM v_/i.test(sql))).toHaveLength(4);
    expect(client.calls.filter(({ sql }) => /FROM v_/i.test(sql)).every(({ values }) =>
      JSON.stringify(values) === JSON.stringify(['2026-09-01', '2026-09-02', 'store-gangnam', '커피', 50001])
    )).toBe(true);
    expect(client.calls.at(-1)?.sql).toMatch(/COMMIT/i);
    expect(client.released).toBe(true);
  });

  it('rolls back and rejects a sheet that exceeds the row limit', async () => {
    const client = new FakeClient({ v_overview_daily: Array.from({ length: 3 }, () => ({ date: '2026-09-01' })) });
    const service = new ExcelExportService({ connect: async () => client }, { maxRowsPerSheet: 2 });

    await expect(service.generate({ from: '2026-09-01', to: '2026-09-01', type: 'overview' }))
      .rejects.toBeInstanceOf(ExcelExportTooLargeError);
    expect(client.calls.at(-1)?.sql).toMatch(/ROLLBACK/i);
    expect(client.released).toBe(true);
  });
});

class FakeClient {
  calls: Array<{ sql: string; values?: unknown[] }> = [];
  released = false;

  constructor(private readonly rowsByView: Record<string, Array<Record<string, unknown>>>) {}

  async query(sql: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> {
    this.calls.push({ sql, values });
    const view = Object.keys(this.rowsByView).find((candidate) => sql.includes(candidate));
    return { rows: view ? this.rowsByView[view].slice(0, Number(values?.[4] ?? Infinity)) : [] };
  }

  release(): void {
    this.released = true;
  }
}
