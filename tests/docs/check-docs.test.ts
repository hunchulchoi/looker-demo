import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  validateCutoverSafety,
  validateImplementationEvidence,
  validateRecoveryDatabasePersistence,
  validateRolePasswordRotation,
} from '../../scripts/docs-evidence.mjs';

describe('requirements implementation evidence', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('accepts concrete repository files and verifies an optional symbol mapping', () => {
    const root = fixtureRoot();

    expect(() => validateImplementationEvidence(
      'R-01',
      '`src/existing.ts#ImportantBoundary`, `db/migrations/001_schema.sql`',
      root,
    )).not.toThrow();
  });

  it('rejects a missing repository path', () => {
    const root = fixtureRoot();

    expect(() => validateImplementationEvidence('R-02', '`src/missing.ts#MissingBoundary`', root))
      .toThrow(/repository path does not exist.*src\/missing\.ts/i);
  });

  it('rejects symbolic prose that is not mapped to a repository path', () => {
    const root = fixtureRoot();

    expect(() => validateImplementationEvidence('R-03', '`ReconciliationService`', root))
      .toThrow(/concrete backticked repository path/i);
  });

  it('rejects a symbol mapping absent from the referenced file', () => {
    const root = fixtureRoot();

    expect(() => validateImplementationEvidence('R-04', '`src/existing.ts#MissingBoundary`', root))
      .toThrow(/symbol.*MissingBoundary.*not found/i);
  });

  function fixtureRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'pos-scm-doc-evidence-'));
    roots.push(root);
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'db/migrations'), { recursive: true });
    writeFileSync(join(root, 'src/existing.ts'), 'export class ImportantBoundary {}\n');
    writeFileSync(join(root, 'db/migrations/001_schema.sql'), 'create table example(id bigint);\n');
    return root;
  }
});

describe('vendor cutover safety evidence', () => {
  it('accepts a fresh vendor database and comparison-before-start rollback order', () => {
    expect(() => validateCutoverSafety(safeCutoverGuide())).not.toThrow();
  });

  it('rejects restoring the Mock rollback dump into the vendor database', () => {
    const guide = safeCutoverGuide().replace(
      'docker compose exec -T postgres createdb --username postgres "$VENDOR_DATABASE"',
      'scripts/restore.sh --confirm "$PRE_CUTOVER_PG_BACKUP" "$VENDOR_DATABASE"',
    );

    expect(() => validateCutoverSafety(guide)).toThrow(/vendor database.*fresh|must not restore/i);
  });

  it('rejects comparing the restored Mock snapshot after starting the old release', () => {
    const guide = safeCutoverGuide().replace(
      'cmp pre-canonical.tsv rollback-canonical.tsv\ngit switch --detach "$PREVIOUS_RELEASE_COMMIT"\ndocker compose --env-file "$ROLLBACK_ENV" up -d app',
      'git switch --detach "$PREVIOUS_RELEASE_COMMIT"\ndocker compose --env-file "$ROLLBACK_ENV" up -d app\ncmp pre-canonical.tsv rollback-canonical.tsv',
    );

    expect(() => validateCutoverSafety(guide)).toThrow(/compare.*before.*start|rollback comparison/i);
  });

  it('rejects comparing restored counts or KPIs after starting the old release', () => {
    const guide = safeCutoverGuide().replace(
      'cmp pre-kpi.tsv rollback-kpi.tsv\ncmp pre-canonical.tsv rollback-canonical.tsv\ngit switch --detach "$PREVIOUS_RELEASE_COMMIT"\ndocker compose --env-file "$ROLLBACK_ENV" up -d app',
      'cmp pre-canonical.tsv rollback-canonical.tsv\ngit switch --detach "$PREVIOUS_RELEASE_COMMIT"\ndocker compose --env-file "$ROLLBACK_ENV" up -d app\ncmp pre-kpi.tsv rollback-kpi.tsv',
    );

    expect(() => validateCutoverSafety(guide)).toThrow(/all rollback comparisons.*before.*start/i);
  });

  it('rejects a vendor procedure without a source-mode gate and zero-Mock proof', () => {
    const guide = safeCutoverGuide()
      .replace('SOURCE_MODE=vendor\n', '')
      .replace('test "$mock_rows" = 0\n', '');

    expect(() => validateCutoverSafety(guide)).toThrow(/SOURCE_MODE=vendor|zero-Mock/i);
  });

  it('rejects a guide that does not say the current Mock-only MVP cannot run vendor acceptance', () => {
    const guide = safeCutoverGuide().replace(
      '현재 MVP는 Mock-only이고 SOURCE_MODE를 구현하지 않았으며 vendor acceptance를 실행할 수 없다.\n',
      '현재 MVP는 SOURCE_MODE를 구현하지 않았다.\n',
    );

    expect(() => validateCutoverSafety(guide)).toThrow(/Mock-only|cannot run vendor acceptance/i);
  });

  it('rejects vendor acceptance that omits approved master-data loading', () => {
    const guide = safeCutoverGuide()
      .replace('vendor master-data adapter loads approved stores and products mappings.\n', '');

    expect(() => validateCutoverSafety(guide)).toThrow(/master.data/i);
  });

  it('rejects vendor acceptance that leaves Mock catalogue seeding enabled', () => {
    const guide = safeCutoverGuide()
      .replace('vendor mode must not execute src/mock/catalog.ts seedCatalogue.\n', '');

    expect(() => validateCutoverSafety(guide)).toThrow(/seedCatalogue|catalog/i);
  });

  it('rejects a sample-only query that does not cover every known Mock store identity', () => {
    const guide = safeCutoverGuide().replace("'store-seongsu'", "'vendor-store'");

    expect(() => validateCutoverSafety(guide)).toThrow(/incomplete.*store-seongsu/i);
  });

  it('rejects a vendor-sales check that does not join the mapped store key', () => {
    const guide = safeCutoverGuide().replace(
      'left join stores store on store.id = sale.store_id',
      'left join stores store on true',
    );

    expect(() => validateCutoverSafety(guide)).toThrow(/missing from approved master data|master data/i);
  });

  it('rejects cutover approval before post-start Mock-catalogue and vendor-sales join checks', () => {
    const verification = `mock_catalog_rows="$(psql -Atc \"select count(*) from stores, products where id in ('store-gangnam','store-hongdae','store-jamsil','store-yeouido','store-seongsu') or name in ('강남점','홍대점','잠실점','여의도점','성수점') or id ~ '^(coffee|beverage|bakery|meal)-[1-5]$' or name ~ '^(커피|음료|베이커리|식사) 상품 [1-5]$'\")"
test "$mock_catalog_rows" = 0
vendor_sales_rows="$(psql -Atc \"select count(*) from sales where source_system = 'vendor'\")"
test "$vendor_sales_rows" -gt 0
unmapped_vendor_sales="$(psql -Atc \"select count(*) from sales sale left join stores store on store.id = sale.store_id left join products product on product.id = sale.product_id where sale.source_system = 'vendor' and (store.id is null or (sale.product_id is not null and product.id is null))\")"
test "$unmapped_vendor_sales" = 0`;
    const guide = safeCutoverGuide().replace(
      `${verification}\nCUTOVER_APPROVAL_RECORD=approved-change-123`,
      `CUTOVER_APPROVAL_RECORD=approved-change-123\n${verification}`,
    );

    expect(() => validateCutoverSafety(guide)).toThrow(/before.*cutover|cutover.*before|catalog|master.data/i);
  });

  function safeCutoverGuide(): string {
    return `
현재 MVP는 Mock-only이고 SOURCE_MODE를 구현하지 않았으며 vendor acceptance를 실행할 수 없다.
SOURCE_MODE=vendor
vendor master-data adapter loads approved stores and products mappings.
vendor mode must not execute src/mock/catalog.ts seedCatalogue.
docker compose stop app grafana
BACKUP_DIR=/srv/recovery scripts/backup.sh
docker compose exec -T postgres createdb --username postgres "$VENDOR_DATABASE"
docker compose --env-file "$VENDOR_ENV" run --rm --no-deps --entrypoint node app dist/db/migrate.js
mock_rows="$(docker compose exec -T postgres psql -Atc \"select count(*) from raw_records where source_system = 'mock'\")"
test "$mock_rows" = 0
docker compose --env-file "$VENDOR_ENV" up -d app
mock_catalog_rows="$(psql -Atc \"select count(*) from stores, products where id in ('store-gangnam','store-hongdae','store-jamsil','store-yeouido','store-seongsu') or name in ('강남점','홍대점','잠실점','여의도점','성수점') or id ~ '^(coffee|beverage|bakery|meal)-[1-5]$' or name ~ '^(커피|음료|베이커리|식사) 상품 [1-5]$'\")"
test "$mock_catalog_rows" = 0
vendor_sales_rows="$(psql -Atc \"select count(*) from sales where source_system = 'vendor'\")"
test "$vendor_sales_rows" -gt 0
unmapped_vendor_sales="$(psql -Atc \"select count(*) from sales sale left join stores store on store.id = sale.store_id left join products product on product.id = sale.product_id where sale.source_system = 'vendor' and (store.id is null or (sale.product_id is not null and product.id is null))\")"
test "$unmapped_vendor_sales" = 0
CUTOVER_APPROVAL_RECORD=approved-change-123
test -n "$CUTOVER_APPROVAL_RECORD"

docker compose --env-file "$VENDOR_ENV" stop app grafana
scripts/restore.sh --confirm "$PRE_CUTOVER_PG_BACKUP" "$ROLLBACK_DATABASE"
psql -Atc 'select source counts' > rollback-source-counts.tsv
psql -Atc 'select KPI snapshot' > rollback-kpi.tsv
psql -Atc 'select canonical snapshot' > rollback-canonical.tsv
cmp pre-source-counts.tsv rollback-source-counts.tsv
cmp pre-kpi.tsv rollback-kpi.tsv
cmp pre-canonical.tsv rollback-canonical.tsv
git switch --detach "$PREVIOUS_RELEASE_COMMIT"
docker compose --env-file "$ROLLBACK_ENV" up -d app
curl --fail http://localhost:3000/health
psql -Atc 'select max(source_updated_at) from raw_records'
failed vendor data is kept in a separate forensic dump and never merged.
`;
  }
});

describe('operations recovery and credential evidence', () => {
  it('accepts a restored database persisted before Compose starts', () => {
    const guide = `
scripts/restore.sh --confirm "$PG_BACKUP" "$RESTORED_DATABASE"
sed -i "s/^POSTGRES_DB=.*/POSTGRES_DB=$RESTORED_DATABASE/" .env
grep -Fx "POSTGRES_DB=$RESTORED_DATABASE" .env
unset POSTGRES_DB
docker compose up -d --build --wait
`;
    expect(() => validateRecoveryDatabasePersistence(guide)).not.toThrow();
  });

  it('rejects a restored database selected only in the current shell', () => {
    const guide = `
scripts/restore.sh --confirm "$PG_BACKUP" "$RESTORED_DATABASE"
export POSTGRES_DB="$RESTORED_DATABASE"
docker compose up -d --build --wait
`;
    expect(() => validateRecoveryDatabasePersistence(guide)).toThrow(/persist.*POSTGRES_DB|\.env/i);
  });

  it('accepts role rotation only when database and env changes precede ordered restarts', () => {
    const guide = `
ALTER ROLE pos_scm PASSWORD
sed -i APP_DB_PASSWORD .env
docker compose up -d --no-deps --force-recreate app
curl --fail http://localhost:3000/health
ALTER ROLE grafanareader PASSWORD
sed -i GRAFANA_READER_PASSWORD .env
docker compose up -d --no-deps --force-recreate grafana
curl --fail http://localhost:3001/api/datasources/uid/pos-scm-postgres/health
`;
    expect(() => validateRolePasswordRotation(guide)).not.toThrow();
  });

  it('rejects role rotation that restarts before persisting the new secret', () => {
    const guide = `
ALTER ROLE pos_scm PASSWORD
docker compose up -d --no-deps --force-recreate app
sed -i APP_DB_PASSWORD .env
curl --fail http://localhost:3000/health
ALTER ROLE grafanareader PASSWORD
sed -i GRAFANA_READER_PASSWORD .env
docker compose up -d --no-deps --force-recreate grafana
curl --fail http://localhost:3001/api/datasources/uid/pos-scm-postgres/health
`;
    expect(() => validateRolePasswordRotation(guide)).toThrow(/env.*before.*restart|rotation order/i);
  });
});
