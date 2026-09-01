import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { validateImplementationEvidence } from '../../scripts/docs-evidence.mjs';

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
