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
  if (!markdown.includes('SOURCE_MODE=vendor')) {
    throw new Error('vendor release acceptance must require SOURCE_MODE=vendor');
  }
  if (/scripts\/restore\.sh[^\n]*\$VENDOR_DATABASE/.test(markdown)) {
    throw new Error('vendor database must be fresh; must not restore a Mock dump into it');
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

function commandIndex(markdown, pattern, fromIndex = 0) {
  if (fromIndex < 0) return -1;
  const match = pattern.exec(markdown.slice(fromIndex));
  return match ? fromIndex + match.index : -1;
}

function isConcreteRepositoryPath(value) {
  if (!value || /[\s*?\[\]~]/.test(value)) return false;
  return value.includes('/') || value.includes('.') || value === 'Dockerfile';
}
