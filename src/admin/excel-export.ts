import ExcelJS from 'exceljs';

export type ExcelExportType = 'all' | 'overview' | 'sales' | 'production' | 'discounts';

export interface ExcelExportFilters {
  from: string;
  to: string;
  type: ExcelExportType;
  storeId?: string;
  category?: string;
}

interface QueryResult<Row> { rows: Row[] }
interface ExportClient {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<QueryResult<Row>>;
  release(): void;
}
interface ExportPool { connect(): Promise<ExportClient> }

export interface ExcelExportResult {
  buffer: Buffer;
  rowCounts: Record<'overview' | 'sales' | 'production' | 'discounts', number>;
}

export class ExcelExportTooLargeError extends Error {
  readonly code = 'EXPORT_TOO_LARGE';

  constructor(readonly sheetName: string, readonly maxRows: number) {
    super(`${sheetName} sheet exceeds ${maxRows} rows`);
    this.name = 'ExcelExportTooLargeError';
  }
}

type Row = Record<string, unknown>;
type SheetKey = keyof ExcelExportResult['rowCounts'];
type Column = { header: string; key: string; width: number; kind?: 'number' | 'percent' };
type SheetDefinition = { key: SheetKey; name: string; sql: string; columns: Column[] };

const DEFINITIONS: Record<SheetKey, SheetDefinition> = {
  overview: {
    key: 'overview', name: '요약',
    sql: `SELECT date, store_name, category, gross_sales, net_sales, discount_amount, transaction_count,
      planned_quantity, produced_quantity, waste_quantity, production_achievement_rate, waste_rate, discount_rate
      FROM v_overview_daily`,
    columns: [
      column('일자 (KST)', 'date', 14), column('지점', 'store_name', 16), column('카테고리', 'category', 14),
      numberColumn('총매출', 'gross_sales'), numberColumn('순매출', 'net_sales'), numberColumn('할인액', 'discount_amount'),
      numberColumn('거래건수', 'transaction_count'), numberColumn('계획수량', 'planned_quantity'),
      numberColumn('생산수량', 'produced_quantity'), numberColumn('폐기수량', 'waste_quantity'),
      percentColumn('생산달성률', 'production_achievement_rate'), percentColumn('폐기율', 'waste_rate'),
      percentColumn('할인율', 'discount_rate'),
    ],
  },
  sales: {
    key: 'sales', name: '매출',
    sql: `SELECT date, store_name, product_name, category, payment_method, gross_sales, discount_amount,
      net_sales, transaction_count, quantity, average_transaction_value FROM v_sales_daily`,
    columns: [
      column('일자 (KST)', 'date', 14), column('지점', 'store_name', 16), column('상품', 'product_name', 24),
      column('카테고리', 'category', 14), column('결제수단', 'payment_method', 14), numberColumn('총매출', 'gross_sales'),
      numberColumn('할인액', 'discount_amount'), numberColumn('순매출', 'net_sales'),
      numberColumn('거래건수', 'transaction_count'), numberColumn('수량', 'quantity'),
      numberColumn('객단가', 'average_transaction_value'),
    ],
  },
  production: {
    key: 'production', name: '생산',
    sql: `SELECT date, store_name, product_name, category, waste_reason, planned_quantity, produced_quantity,
      waste_quantity, defective_quantity, production_achievement_rate, waste_rate, estimated_loss_amount
      FROM v_production_daily`,
    columns: [
      column('일자 (KST)', 'date', 14), column('지점', 'store_name', 16), column('상품', 'product_name', 24),
      column('카테고리', 'category', 14), column('폐기사유', 'waste_reason', 18), numberColumn('계획수량', 'planned_quantity'),
      numberColumn('생산수량', 'produced_quantity'), numberColumn('폐기수량', 'waste_quantity'),
      numberColumn('불량수량', 'defective_quantity'), percentColumn('생산달성률', 'production_achievement_rate'),
      percentColumn('폐기율', 'waste_rate'), numberColumn('추정손실액', 'estimated_loss_amount'),
    ],
  },
  discounts: {
    key: 'discounts', name: '할인',
    sql: `SELECT date, store_name, product_name, category, discount_type, discount_amount, gross_sales,
      net_sales, discounted_transaction_count, discount_rate FROM v_discounts_daily`,
    columns: [
      column('일자 (KST)', 'date', 14), column('지점', 'store_name', 16), column('상품', 'product_name', 24),
      column('카테고리', 'category', 14), column('할인유형', 'discount_type', 18), numberColumn('할인액', 'discount_amount'),
      numberColumn('총매출', 'gross_sales'), numberColumn('순매출', 'net_sales'),
      numberColumn('할인거래건수', 'discounted_transaction_count'), percentColumn('할인율', 'discount_rate'),
    ],
  },
};

export class ExcelExportService {
  private readonly maxRowsPerSheet: number;

  constructor(private readonly pool: ExportPool, options: { maxRowsPerSheet?: number } = {}) {
    this.maxRowsPerSheet = options.maxRowsPerSheet ?? 50_000;
  }

  async generate(filters: ExcelExportFilters): Promise<ExcelExportResult> {
    const client = await this.pool.connect();
    const rowCounts = { overview: 0, sales: 0, production: 0, discounts: 0 };
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL statement_timeout = '15000ms'");
      const definitions = selectedDefinitions(filters.type);
      const results: Array<{ definition: SheetDefinition; rows: Row[] }> = [];
      for (const definition of definitions) {
        const result = await client.query<Row>(`${definition.sql}
          WHERE (date AT TIME ZONE 'Asia/Seoul')::date BETWEEN $1::date AND $2::date
            AND ($3::text IS NULL OR store_id = $3)
            AND ($4::text IS NULL OR category = $4)
          ORDER BY date, store_name, category NULLS LAST
          LIMIT $5`, [filters.from, filters.to, filters.storeId ?? null, filters.category ?? null, this.maxRowsPerSheet + 1]);
        if (result.rows.length > this.maxRowsPerSheet) {
          throw new ExcelExportTooLargeError(definition.name, this.maxRowsPerSheet);
        }
        rowCounts[definition.key] = result.rows.length;
        results.push({ definition, rows: result.rows });
      }
      await client.query('COMMIT');
      return { buffer: await createWorkbook(results, filters), rowCounts };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

function selectedDefinitions(type: ExcelExportType): SheetDefinition[] {
  if (type === 'all') return [DEFINITIONS.overview, DEFINITIONS.sales, DEFINITIONS.production, DEFINITIONS.discounts];
  return [DEFINITIONS[type]];
}

async function createWorkbook(
  results: Array<{ definition: SheetDefinition; rows: Row[] }>,
  filters: ExcelExportFilters,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'POS·SCM BI';
  workbook.created = new Date();
  workbook.properties.date1904 = false;
  for (const { definition, rows } of results) {
    const sheet = workbook.addWorksheet(definition.name, { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = definition.columns.map(({ header, key, width }) => ({ header, key, width }));
    for (const source of rows) {
      const output: Row = {};
      for (const columnDefinition of definition.columns) {
        output[columnDefinition.key] = excelValue(source[columnDefinition.key], columnDefinition.kind);
      }
      sheet.addRow(output);
    }
    sheet.autoFilter = { from: 'A1', to: `${columnLetter(definition.columns.length)}1` };
    const header = sheet.getRow(1);
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1D4ED8' } };
    header.alignment = { vertical: 'middle', horizontal: 'center' };
    header.height = 24;
    definition.columns.forEach((definitionColumn, index) => {
      if (definitionColumn.kind === 'number') sheet.getColumn(index + 1).numFmt = '#,##0';
      if (definitionColumn.kind === 'percent') sheet.getColumn(index + 1).numFmt = '0.00"%"';
    });
    sheet.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
    sheet.headerFooter.oddFooter = `POS·SCM 분석 · ${filters.from} ~ ${filters.to}`;
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function excelValue(value: unknown, kind?: Column['kind']): string | number {
  if (value === null || value === undefined) return '';
  if (kind === 'number' || kind === 'percent') {
    const number = Number(value);
    return Number.isFinite(number) ? number : '';
  }
  const text = value instanceof Date ? value.toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }) : String(value);
  return /^[=+\-@\t\r\n]/.test(text) ? `'${text}` : text;
}

function column(header: string, key: string, width: number): Column { return { header, key, width }; }
function numberColumn(header: string, key: string): Column { return { header, key, width: 16, kind: 'number' }; }
function percentColumn(header: string, key: string): Column { return { header, key, width: 14, kind: 'percent' }; }

function columnLetter(number: number): string {
  let result = '';
  for (let current = number; current > 0; current = Math.floor((current - 1) / 26)) {
    result = String.fromCharCode(65 + ((current - 1) % 26)) + result;
  }
  return result;
}
