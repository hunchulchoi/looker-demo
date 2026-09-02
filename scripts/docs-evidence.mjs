import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

export function validateImplementationEvidence(requirementId, evidence, repositoryRoot = process.cwd()) {
  const references = [...evidence.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
  if (references.length === 0) {
    throw new Error(`${requirementId} implementation evidence requires a concrete backticked repository path`);
  }

  for (const reference of references) {
    const [pathPart, symbol, ...extra] = reference.split('#');
    if (
      extra.length > 0 || !isConcreteRepositoryPath(pathPart) ||
      isAbsolute(pathPart) || pathPart.split('/').includes('..')
    ) {
      throw new Error(`${requirementId} implementation evidence requires a concrete backticked repository path: ${reference}`);
    }
    const target = resolve(repositoryRoot, pathPart);
    const targetRelative = relative(resolve(repositoryRoot), target);
    if (targetRelative.startsWith('..') || !existsSync(target)) {
      throw new Error(`${requirementId} repository path does not exist: ${pathPart}`);
    }
    if (symbol) {
      if (!statSync(target).isFile() || !readFileSync(target, 'utf8').includes(symbol)) {
        throw new Error(`${requirementId} symbol ${symbol} was not found in ${pathPart}`);
      }
    }
  }
}

export function validateCutoverSafety(markdown) {
  if (!/현재[^\n]*(?:SOURCE_MODE|Mock)[^\n]*(?:구현하지 않았|구현되어 있지 않|지원하지 않)/i.test(markdown)) {
    throw new Error('cutover guide must state that the current Mock MVP does not implement vendor source mode');
  }
  if (!markdown.split('\n').some((line) =>
    /현재/i.test(line)
    && /Mock-only|Mock 전용/i.test(line)
    && /vendor(?: release)? acceptance/i.test(line)
    && /실행할 수 없|수행할 수 없|cannot run/i.test(line))) {
    throw new Error('cutover guide must state that the current Mock-only MVP cannot run vendor acceptance');
  }
  if (!markdown.includes('SOURCE_MODE=vendor')) {
    throw new Error('vendor release acceptance must require SOURCE_MODE=vendor');
  }
  if (/scripts\/restore\.sh[^\n]*\$VENDOR_DATABASE/.test(markdown)) {
    throw new Error('vendor database must be fresh; must not restore a Mock dump into it');
  }

  const masterDataAcceptance = lineIndex(markdown, (line) =>
    /vendor[ -]?master-data/i.test(line)
    && /adapter|어댑터/i.test(line)
    && /load|적재|로딩/i.test(line)
    && /approved|승인/i.test(line)
    && /stores/i.test(line)
    && /products/i.test(line));
  if (masterDataAcceptance < 0) {
    throw new Error('vendor acceptance must require an approved stores/products master-data adapter and loading mapping');
  }
  const mockCatalogueDisable = lineIndex(markdown, (line) =>
    /src\/mock\/catalog\.ts/.test(line)
    && /seedCatalogue/.test(line)
    && /must not execute|do not execute|실행하지 않|제거|비활성|disable|remove/i.test(line));
  if (mockCatalogueDisable < 0) {
    throw new Error('vendor acceptance must remove or disable src/mock/catalog.ts seedCatalogue in vendor mode');
  }

  const freshDatabase = commandIndex(markdown, /createdb[^\n]*\$VENDOR_DATABASE/);
  const migration = commandIndex(markdown, /run[^\n]*--entrypoint node app dist\/db\/migrate\.js/);
  const mockQuery = commandIndex(markdown, /source_system\s*=\s*['"]mock['"]/i, migration);
  const zeroMockProof = commandIndex(markdown, /test\s+["']?\$mock_rows["']?\s*=\s*0/, mockQuery);
  const vendorStart = commandIndex(markdown, /docker compose[^\n]*--env-file[^\n]*\$VENDOR_ENV[^\n]*up[^\n]*(?:app|--wait)/, zeroMockProof);
  if (freshDatabase < 0) throw new Error('vendor database must be created fresh with createdb');
  if (migration < freshDatabase) throw new Error('fresh vendor database must receive schema migrations before validation');
  if (mockQuery < migration || zeroMockProof < mockQuery) {
    throw new Error('cutover guide must include a reproducible zero-Mock proof after migration');
  }
  if (vendorStart < zeroMockProof) {
    throw new Error('zero-Mock proof must complete before the vendor app starts or receives traffic');
  }
  if (masterDataAcceptance > freshDatabase || mockCatalogueDisable > freshDatabase) {
    throw new Error('vendor master-data and Mock-catalogue acceptance must be defined before cutover database creation');
  }

  const mockCatalogueQuery = commandIndex(markdown, /mock_catalog_rows\s*=/i, vendorStart);
  const mockCatalogueZero = commandIndex(markdown, /test\s+["']?\$mock_catalog_rows["']?\s*=\s*0/i, mockCatalogueQuery);
  if (mockCatalogueQuery < vendorStart || mockCatalogueZero < mockCatalogueQuery) {
    throw new Error('vendor startup must be followed by a zero-count proof for known Mock catalogue IDs and names');
  }
  const mockCatalogueProof = markdown.slice(mockCatalogueQuery, mockCatalogueZero);
  for (const token of [
    'stores', 'products',
    'store-gangnam', 'store-hongdae', 'store-jamsil', 'store-yeouido', 'store-seongsu',
    '강남점', '홍대점', '잠실점', '여의도점', '성수점',
    'coffee', 'beverage', 'bakery', 'meal', '커피', '음료', '베이커리', '식사', '[1-5]',
  ]) {
    if (!mockCatalogueProof.includes(token)) {
      throw new Error(`known Mock catalogue absence proof is incomplete: ${token}`);
    }
  }

  const vendorSalesQuery = commandIndex(markdown, /vendor_sales_rows\s*=/i, mockCatalogueZero);
  const vendorSalesPositive = commandIndex(markdown, /test\s+["']?\$vendor_sales_rows["']?\s*-gt\s*0/i, vendorSalesQuery);
  const unmappedVendorSalesQuery = commandIndex(markdown, /unmapped_vendor_sales\s*=/i, vendorSalesPositive);
  const unmappedVendorSalesZero = commandIndex(markdown, /test\s+["']?\$unmapped_vendor_sales["']?\s*=\s*0/i, unmappedVendorSalesQuery);
  if (
    vendorSalesQuery < mockCatalogueZero
    || vendorSalesPositive < vendorSalesQuery
    || unmappedVendorSalesQuery < vendorSalesPositive
    || unmappedVendorSalesZero < unmappedVendorSalesQuery
  ) {
    throw new Error('vendor startup must prove non-empty vendor sales join approved master data');
  }
  const vendorMasterJoinProof = markdown.slice(unmappedVendorSalesQuery, unmappedVendorSalesZero);
  for (const pattern of [
    /from\s+sales/i,
    /left\s+join\s+stores/i,
    /left\s+join\s+products/i,
    /store\.id\s*=\s*sale\.store_id/i,
    /product\.id\s*=\s*sale\.product_id/i,
    /store\.id\s+is\s+null/i,
    /product\.id\s+is\s+null/i,
    /source_system/i,
  ]) {
    if (!pattern.test(vendorMasterJoinProof)) {
      throw new Error('vendor sales proof must detect store/product rows missing from approved master data');
    }
  }

  const cutoverApproval = commandIndex(markdown, /CUTOVER_APPROVAL_RECORD\s*=/, vendorStart);
  if (cutoverApproval < unmappedVendorSalesZero) {
    throw new Error('Mock catalogue and vendor master-data checks must complete before cutover approval');
  }

  const rollbackStop = commandIndex(markdown, /docker compose[^\n]*\$VENDOR_ENV[^\n]*stop[^\n]*app[^\n]*grafana/, vendorStart);
  const rollbackRestore = commandIndex(markdown, /scripts\/restore\.sh[^\n]*\$PRE_CUTOVER_PG_BACKUP[^\n]*\$ROLLBACK_DATABASE/, rollbackStop);
  const rollbackSourceSnapshot = commandIndex(markdown, /rollback-source-counts[^\n]*\.tsv/, rollbackRestore);
  const rollbackKpiSnapshot = commandIndex(markdown, /rollback-kpi[^\n]*\.tsv/, rollbackRestore);
  const rollbackCanonicalSnapshot = commandIndex(markdown, /(?:rollback-canonical|rollback[^\n]*canonical)[^\n]*\.tsv/, rollbackRestore);
  const sourceComparison = commandIndex(markdown, /cmp[^\n]*pre-source-counts[^\n]*rollback-source-counts/, rollbackSourceSnapshot);
  const kpiComparison = commandIndex(markdown, /cmp[^\n]*pre-kpi[^\n]*rollback-kpi/, rollbackKpiSnapshot);
  const canonicalComparison = commandIndex(markdown, /cmp[^\n]*(?:pre-canonical|pre[^\n]*canonical)[^\n]*(?:rollback-canonical|rollback[^\n]*canonical)/, rollbackCanonicalSnapshot);
  const oldRelease = commandIndex(markdown, /git switch[^\n]*\$PREVIOUS_RELEASE_COMMIT/, rollbackRestore);
  const rollbackStart = commandIndex(markdown, /docker compose[^\n]*\$ROLLBACK_ENV[^\n]*up[^\n]*(?:app|--wait)/, rollbackRestore);
  const snapshots = [rollbackSourceSnapshot, rollbackKpiSnapshot, rollbackCanonicalSnapshot];
  const comparisons = [sourceComparison, kpiComparison, canonicalComparison];
  if (rollbackStop < vendorStart || rollbackRestore < rollbackStop || snapshots.some((index) => index < rollbackRestore)) {
    throw new Error('rollback must stop writers, restore the Mock dump, and create count, KPI, and canonical snapshots in that order');
  }
  if (comparisons.some((index, position) => index < snapshots[position])) {
    throw new Error('rollback comparison is missing or precedes its restored snapshot');
  }
  const lastComparison = Math.max(...comparisons);
  if (oldRelease < lastComparison || rollbackStart < lastComparison) {
    throw new Error('all rollback comparisons must complete before switching to and starting the old Mock release');
  }
  const postStartHealth = commandIndex(markdown, /curl[^\n]*\/health/, rollbackStart);
  const postStartFreshness = commandIndex(markdown, /max\(source_updated_at\)|post[_ -]?rollback|freshness/i, rollbackStart);
  if (postStartHealth < rollbackStart || postStartFreshness < rollbackStart) {
    throw new Error('rollback post-start verification must include health and data freshness');
  }
  if (!/(?:forensic|포렌식)[^\n]*(?:never merged|병합하지 않)|(?:never merged|병합하지 않)[^\n]*(?:forensic|포렌식)/i.test(markdown)) {
    throw new Error('failed vendor data must remain in a separate forensic copy and never be merged');
  }
}

export function validateRecoveryDatabasePersistence(markdown) {
  const restore = commandIndex(markdown, /scripts\/restore\.sh[^\n]*\$RESTORED_DATABASE/);
  const persist = commandIndex(
    markdown,
    /sed[^\n]*POSTGRES_DB[^\n]*RESTORED_DATABASE[^\n]*\.env|(?:write|update|persist)[^\n]*POSTGRES_DB[^\n]*\.env/i,
    restore,
  );
  const verify = commandIndex(markdown, /grep[^\n]*POSTGRES_DB[^\n]*RESTORED_DATABASE[^\n]*\.env/, persist);
  const unsetOverride = commandIndex(markdown, /unset\s+POSTGRES_DB/, verify);
  const start = commandIndex(markdown, /docker compose[^\n]*up[^\n]*(?:--wait|--build)/, restore);
  if (restore < 0 || persist < restore || verify < persist || unsetOverride < verify || start < unsetOverride) {
    throw new Error('recovery must persist POSTGRES_DB in .env, verify it, and clear shell overrides before Compose starts');
  }
}

export function validateRolePasswordRotation(markdown) {
  const appAlter = commandIndex(markdown, /ALTER ROLE\s+pos_scm\s+PASSWORD/i);
  const appEnv = commandIndex(markdown, /(?:sed|update)[^\n]*APP_DB_PASSWORD[^\n]*\.env/i, appAlter);
  const appRestart = commandIndex(markdown, /docker compose[^\n]*force-recreate[^\n]*app/, appAlter);
  const appHealth = commandIndex(markdown, /curl[^\n]*localhost:3000\/health/, appRestart);
  const readerAlter = commandIndex(markdown, /ALTER ROLE\s+grafanareader\s+PASSWORD/i, appHealth);
  const readerEnv = commandIndex(markdown, /(?:sed|update)[^\n]*GRAFANA_READER_PASSWORD[^\n]*\.env/i, readerAlter);
  const readerRestart = commandIndex(markdown, /docker compose[^\n]*force-recreate[^\n]*grafana/, readerAlter);
  const readerHealth = commandIndex(markdown, /curl[^\n]*datasources\/uid\/pos-scm-postgres\/health/, readerRestart);
  if (
    appAlter < 0 || appEnv < appAlter || appRestart < appEnv || appHealth < appRestart
    || readerAlter < appHealth || readerEnv < readerAlter || readerRestart < readerEnv
    || readerHealth < readerRestart
  ) {
    throw new Error('role rotation order requires each database and .env change before its service restart and health check');
  }
}

function commandIndex(markdown, pattern, fromIndex = 0) {
  if (fromIndex < 0) return -1;
  const match = pattern.exec(markdown.slice(fromIndex));
  return match ? fromIndex + match.index : -1;
}

function lineIndex(markdown, predicate) {
  let offset = 0;
  for (const line of markdown.split('\n')) {
    if (predicate(line)) return offset;
    offset += line.length + 1;
  }
  return -1;
}

function isConcreteRepositoryPath(value) {
  if (!value || /[\s*?\[\]~]/.test(value)) return false;
  return value.includes('/') || value.includes('.') || value === 'Dockerfile';
}
