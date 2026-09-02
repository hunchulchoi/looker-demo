import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dashboardDirectory = join(process.cwd(), 'grafana/dashboards');

type Target = { rawSql?: string };
type Panel = {
  title?: string;
  type?: string;
  datasource?: { uid?: string };
  fieldConfig?: { defaults?: { unit?: string; thresholds?: unknown; mappings?: unknown } };
  targets?: Target[];
  panels?: Panel[];
};
type Dashboard = {
  uid: string;
  title: string;
  refresh: string;
  timezone: string;
  schemaVersion: number;
  panels: Panel[];
  templating: { list: Array<{ name: string; type: string; query?: string }> };
};

const expectedTitles: Record<string, string[]> = {
  'overview.json': [
    '선택 기간 누적 순매출액', '전사 생산 달성률', '평균 할인율', '총 주문 거래수',
    '전사 매출·생산·할인 통합 추이', '지점별 종합 성과 비교 요약',
  ],
  'sales.json': [
    '총매출액', '순매출액', '총 결제 거래수', '평균 객단가 (ATV)', '전일 대비 증감율', '전주 대비 증감율',
    '일별 매출 및 결제 건수 추이', '매출 상위 TOP 10 상품', '결제 수단별 매출 비중',
  ],
  'production.json': [
    '총 생산 계획량', '총 정상 생산량', '종합 생산 달성률', '종합 폐기/불량률',
    '일별 생산 계획 vs 실적 vs 폐기량', '지점별 생산 달성률 현황', '품목별 폐기 원인 및 추정 손실액',
  ],
  'discounts.json': [
    '총 할인 지원 금액', '평균 할인율', '할인 적용 주문수', '전체 주문 대비 할인율',
    '할인 유형별 금액 비중', '일별 할인 지원액 및 순매출 추이', '할인 적용 상위 상품 성과 분석',
  ],
  'operations.json': [
    '수집 파이프라인 건전성', '최종 수집 성공 시각', '수집 지연 시간', '연속 API 실패 횟수',
    '분당 레코드 수집 처리량', '재시도 백오프 지연 시간 추이', '미해결 수집 실패 로그',
    '격리 레코드 현황', '정기 대사 불일치 이력', '수동 재수집 작업 큐 상태',
  ],
};

function flattenPanels(panels: Panel[]): Panel[] {
  return panels.flatMap((panel) => [panel, ...flattenPanels(panel.panels ?? [])]);
}

async function loadDashboards(): Promise<Array<{ file: string; dashboard: Dashboard }>> {
  const files = (await readdir(dashboardDirectory)).filter((file) => file.endsWith('.json')).sort();
  return Promise.all(files.map(async (file) => ({
    file,
    dashboard: JSON.parse(await readFile(join(dashboardDirectory, file), 'utf8')) as Dashboard,
  })));
}

describe('Grafana provisioning', () => {
  it('configures the PostgreSQL datasource as the Grafana read-only account', async () => {
    const compose = await readFile(join(process.cwd(), 'docker-compose.yml'), 'utf8');
    const datasource = await readFile(join(process.cwd(), 'grafana/provisioning/datasources.yml'), 'utf8');
    const dashboards = await readFile(join(process.cwd(), 'grafana/provisioning/dashboards.yml'), 'utf8');
    const grafanaConfig = await readFile(join(process.cwd(), 'grafana/grafana.ini'), 'utf8');

    expect(datasource).toMatch(/uid:\s*pos-scm-postgres/);
    expect(datasource).toMatch(/user:\s*grafanareader/);
    expect(datasource).toMatch(/database:\s*\$\{POSTGRES_DB\}/);
    expect(datasource).toMatch(/sslmode:\s*disable/);
    expect(datasource).toMatch(/timescaledb:\s*false/);
    expect(dashboards).toContain('/var/lib/grafana/dashboards');
    expect(dashboards).toMatch(/updateIntervalSeconds:\s*10/);
    expect(grafanaConfig).toMatch(/default_timezone\s*=\s*Asia\/Seoul/);
    expect(grafanaConfig).toMatch(/default_language\s*=\s*ko-KR/);
    expect(grafanaConfig).toMatch(/min_refresh_interval\s*=\s*10s/);
    expect(grafanaConfig).toMatch(/default_home_dashboard_path\s*=\s*\/var\/lib\/grafana\/dashboards\/overview\.json/);
    expect(compose).toMatch(/image:\s*grafana\/grafana:13\.2\.0/);
  });

  it('revokes base-table access and grants only restricted dashboard views', async () => {
    const migration = await readFile(join(process.cwd(), 'db/migrations/008_analytics_security_fixes.sql'), 'utf8');
    expect(migration).toMatch(/REVOKE\s+ALL\s+ON\s+stores,\s*products,[\s\S]+quarantined_records[\s\S]+FROM\s+grafanareader/i);
    expect(migration).toMatch(/GRANT\s+SELECT\s+ON[\s\S]+v_dashboard_stores[\s\S]+v_quarantined_records_open[\s\S]+TO\s+grafanareader/i);
    expect(migration).not.toMatch(/GRANT\s+(?:INSERT|UPDATE|DELETE|ALL)/i);
  });

  it('replaces the quarantine metadata view grant with the sanitized dashboard view', async () => {
    const migration = await readFile(join(process.cwd(), 'db/migrations/009_quarantine_payload_summary.sql'), 'utf8');
    expect(migration).toMatch(/REVOKE\s+ALL\s+ON\s+v_quarantined_records_open\s+FROM\s+grafanareader/i);
    expect(migration).toMatch(/GRANT\s+SELECT\s+ON\s+v_quarantined_records_dashboard\s+TO\s+grafanareader/i);
  });

  it('never grants protected base tables in fresh migration 007 and revokes them on upgrade', async () => {
    const fresh = await readFile(join(process.cwd(), 'db/migrations/007_analytics_views.sql'), 'utf8');
    const upgrade = await readFile(join(process.cwd(), 'db/migrations/011_final_analytics_security.sql'), 'utf8');

    expect(fresh).not.toMatch(/GRANT\s+SELECT\s+ON\s+stores|GRANT\s+SELECT[\s\S]+ingestion_failures/i);
    expect(upgrade).toMatch(/REVOKE\s+ALL\s+ON\s+stores,\s*products,[\s\S]+FROM\s+grafanareader/i);
  });

  it('defensively revokes every sensitive base table from the dashboard reader', async () => {
    const hardening = await readFile(join(process.cwd(), 'db/migrations/012_grafana_base_table_hardening.sql'), 'utf8');

    for (const table of ['raw_records', 'sales', 'production', 'discounts', 'audit_logs']) {
      expect(hardening).toMatch(new RegExp(`REVOKE\\s+ALL[\\s\\S]+\\b${table}\\b[\\s\\S]+FROM\\s+grafanareader`, 'i'));
    }
  });
});

describe('Grafana dashboards', () => {
  it('uses only color modes supported by the deployed Grafana version', async () => {
    const supportedModes = new Set([
      'fixed', 'shades', 'thresholds', 'palette-classic', 'palette-classic-by-name',
      'continuous-GrYlRd', 'continuous-RdYlGr', 'continuous-BlYlRd', 'continuous-YlRd',
      'continuous-BlPu', 'continuous-YlBl', 'continuous-blues', 'continuous-reds',
      'continuous-greens', 'continuous-purples',
    ]);

    for (const { file, dashboard } of await loadDashboards()) {
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
          value.forEach(visit);
          return;
        }
        if (!value || typeof value !== 'object') return;

        const record = value as Record<string, unknown>;
        if ('fixedColor' in record && typeof record.mode === 'string') {
          expect(supportedModes, `${file}: unsupported color mode ${record.mode}`).toContain(record.mode);
        }
        Object.values(record).forEach(visit);
      };

      visit(dashboard);
    }
  });

  it('provides exactly five parseable dashboards with unique stable identities', async () => {
    const dashboards = await loadDashboards();
    expect(dashboards.map(({ file }) => file)).toEqual(Object.keys(expectedTitles).sort());
    expect(new Set(dashboards.map(({ dashboard }) => dashboard.uid)).size).toBe(5);
    expect(new Set(dashboards.map(({ dashboard }) => dashboard.title)).size).toBe(5);
  });

  it('uses KST, ten-second refresh, and common store/category variables everywhere', async () => {
    for (const { dashboard } of await loadDashboards()) {
      expect(dashboard.refresh).toBe('10s');
      expect(dashboard.timezone).toBe('Asia/Seoul');
      expect(dashboard.schemaVersion).toBeGreaterThanOrEqual(40);
      expect(dashboard.templating.list.map(({ name }) => name)).toEqual(['store', 'category']);
      for (const variable of dashboard.templating.list) {
        expect(variable.type).toBe('query');
        expect(variable.allValue).toBe("'__all'");
        expect(variable.current).toEqual({ selected: true, text: ['All'], value: ['$__all'] });
        expect(variable.query).toMatch(/^SELECT\b/i);
        expect(variable.query).toMatch(/\bv_dashboard_(?:stores|categories)\b/i);
        expect(variable.query).not.toMatch(/\b(?:stores|products)\b/i);
      }
    }
  });

  it('contains every approved Korean panel and uses the provisioned datasource', async () => {
    for (const { file, dashboard } of await loadDashboards()) {
      const panels = flattenPanels(dashboard.panels);
      expect(panels.map(({ title }) => title)).toEqual(expect.arrayContaining(expectedTitles[file]));
      expect(panels.filter(({ title }) => expectedTitles[file].includes(title ?? ''))).toHaveLength(expectedTitles[file].length);
      for (const panel of panels.filter(({ targets }) => (targets?.length ?? 0) > 0)) {
        expect(panel.datasource?.uid).toBe('pos-scm-postgres');
      }
    }
  });

  it('keeps panel SQL read-only and backed only by restricted analytics views', async () => {
    const forbidden = /\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY|CALL)\b/i;
    const approvedRelations = /\b(?:v_sales_daily|v_production_daily|v_discounts_daily|v_overview_daily|v_ingestion_health|v_ingestion_health_snapshot|v_ingestion_runs_history|v_ingestion_failures_open|v_quarantined_records_dashboard|v_reconciliation_mismatches|v_reprocessing_jobs_status)\b/i;
    const forbiddenRelations = /\b(?:ingestion_runs|ingestion_failures|quarantined_records|reconciliation_results|reprocessing_jobs)\b/i;

    for (const { dashboard } of await loadDashboards()) {
      for (const panel of flattenPanels(dashboard.panels)) {
        for (const target of panel.targets ?? []) {
          expect(target.rawSql).toMatch(/^\s*(?:SELECT|WITH)\b/i);
          expect(target.rawSql).not.toMatch(forbidden);
          expect(target.rawSql).toMatch(approvedRelations);
          expect(target.rawSql).not.toMatch(forbiddenRelations);
        }
      }
    }
  });

  it('uses escaped SQL variables for both all-value sentinels and selected values', async () => {
    for (const { dashboard } of await loadDashboards()) {
      for (const panel of flattenPanels(dashboard.panels)) {
        for (const target of panel.targets ?? []) {
          const sql = target.rawSql ?? '';
          expect(sql).not.toMatch(/\$\{(?:store|category):raw\}/);
          for (const variable of ['store', 'category']) {
            if (!sql.includes(`\${${variable}:sqlstring}`)) continue;
            expect(sql).toContain(`'__all' IN (\${${variable}:sqlstring})`);
            expect(sql).toContain(`IN (\${${variable}:sqlstring})`);
          }
        }
      }
    }
  });

  it('labels daily sales honestly and uses mapped payment and waste dimensions', async () => {
    const dashboards = await loadDashboards();
    const sales = dashboards.find(({ file }) => file === 'sales.json')!.dashboard;
    const production = dashboards.find(({ file }) => file === 'production.json')!.dashboard;
    const dailySales = flattenPanels(sales.panels).find(({ title }) => title === '일별 매출 및 결제 건수 추이');
    const payments = flattenPanels(sales.panels).find(({ title }) => title === '결제 수단별 매출 비중');
    const waste = flattenPanels(production.panels).find(({ title }) => title === '품목별 폐기 원인 및 추정 손실액');

    expect(dailySales?.targets?.[0]?.rawSql).toMatch(/GROUP BY\s+date/i);
    expect(payments?.targets?.[0]?.rawSql).toContain('payment_method');
    expect(waste?.targets?.[0]?.rawSql).toContain('waste_reason');
    expect(waste?.targets?.[0]?.rawSql).toContain('estimated_loss_amount');
  });

  it('shows only the sanitized quarantine payload summary', async () => {
    const operations = (await loadDashboards()).find(({ file }) => file === 'operations.json')!.dashboard;
    const quarantine = flattenPanels(operations.panels).find(({ title }) => title === '격리 레코드 현황');
    const sql = quarantine?.targets?.[0]?.rawSql;

    expect(sql).toContain('payload_summary AS "페이로드 요약"');
    expect(sql).toContain('v_quarantined_records_dashboard');
    expect(sql).not.toMatch(/payload::|->|jsonb_/i);
  });

  it('keeps current health snapshots independent of the selected historical time range', async () => {
    const operations = (await loadDashboards()).find(({ file }) => file === 'operations.json')!.dashboard;
    const snapshotTitles = [
      '수집 파이프라인 건전성', '최종 수집 성공 시각', '수집 지연 시간', '연속 API 실패 횟수',
    ];

    for (const panel of flattenPanels(operations.panels)) {
      const sql = panel.targets?.[0]?.rawSql;
      if (!sql) continue;
      if (snapshotTitles.includes(panel.title ?? '')) expect(sql).not.toContain('$__timeFilter');
      else expect(sql).toContain('$__timeFilter');
    }
  });

  it('uses won and percent formatting and consistent operational health colors', async () => {
    const dashboards = await loadDashboards();
    const units = dashboards.flatMap(({ dashboard }) =>
      flattenPanels(dashboard.panels).map((panel) => panel.fieldConfig?.defaults?.unit).filter(Boolean),
    );
    expect(units).toContain('currencyKRW');
    expect(units).toContain('percent');

    const operations = dashboards.find(({ file }) => file === 'operations.json')!.dashboard;
    const health = flattenPanels(operations.panels).find(({ title }) => title === '수집 파이프라인 건전성');
    expect(JSON.stringify(health?.fieldConfig?.defaults?.mappings)).toContain('정상 가동');
    expect(JSON.stringify(health?.fieldConfig?.defaults?.mappings)).toContain('수집 지연');
    expect(JSON.stringify(health?.fieldConfig?.defaults?.mappings)).toContain('오류 중단');
    expect(JSON.stringify(health?.fieldConfig?.defaults?.mappings)).toMatch(/green|yellow|red/);
  });

  it('calculates sales comparisons from the latest selected business date', async () => {
    const sales = (await loadDashboards()).find(({ file }) => file === 'sales.json')!.dashboard;
    const comparisons = new Map([
      ['전일 대비 증감율', "INTERVAL '1 day'"],
      ['전주 대비 증감율', "INTERVAL '7 days'"],
    ]);

    for (const [title, interval] of comparisons) {
      const panel = flattenPanels(sales.panels).find((candidate) => candidate.title === title);
      expect(panel?.targets?.[0]?.rawSql).toContain(interval);
      expect(panel?.targets?.[0]?.rawSql).not.toMatch(/LAG\s*\(/i);
    }
  });

  it('shows API-call, source-data, and successful-checkpoint freshness together', async () => {
    const operations = (await loadDashboards()).find(({ file }) => file === 'operations.json')!.dashboard;
    const freshness = flattenPanels(operations.panels).find(
      ({ title }) => title === '최종 수집 성공 시각',
    );
    const sql = freshness?.targets?.[0]?.rawSql;

    expect(sql).toContain('"마지막 API 호출 시각"');
    expect(sql).toContain('"최신 데이터 시각"');
    expect(sql).toContain('"성공한 수집 실행 완료 시각"');
    expect(sql).toContain('"소스 워터마크 시각"');
    expect(sql?.match(/MIN\(EXTRACT\(/gi) ?? []).toHaveLength(4);
    expect(sql).not.toMatch(/MAX\(EXTRACT\(/i);
  });
});
