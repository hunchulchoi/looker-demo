import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  validateCutoverSafety,
  validateImplementationEvidence,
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

  function safeCutoverGuide(): string {
    return `
현재 MVP는 SOURCE_MODE를 구현하지 않았으며 vendor release acceptance 전에는 아래 명령을 실행하지 않는다.
SOURCE_MODE=vendor
docker compose stop app grafana
BACKUP_DIR=/srv/recovery scripts/backup.sh
docker compose exec -T postgres createdb --username postgres "$VENDOR_DATABASE"
docker compose --env-file "$VENDOR_ENV" run --rm --no-deps --entrypoint node app dist/db/migrate.js
mock_rows="$(docker compose exec -T postgres psql -Atc \"select count(*) from raw_records where source_system = 'mock'\")"
test "$mock_rows" = 0
docker compose --env-file "$VENDOR_ENV" up -d app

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
