import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Docker smoke project guard', () => {
  it.each(['production', 'pos_scm_smoke_someone_else'])(
    'refuses inherited Compose project %s before invoking Docker',
    (inheritedProject) => {
      const fakeBin = mkdtempSync(join(tmpdir(), 'pos-scm-smoke-guard-'));
      const fakeDocker = join(fakeBin, 'docker');
      writeFileSync(fakeDocker, '#!/bin/sh\nprintf "DOCKER_WAS_INVOKED\\n" >&2\nexit 99\n');
      chmodSync(fakeDocker, 0o700);
      try {
        const result = spawnSync('bash', ['tests/smoke.sh'], {
          cwd: process.cwd(),
          env: {
            ...process.env,
            COMPOSE_PROJECT_NAME: inheritedProject,
            PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          },
          encoding: 'utf8',
        });

        expect(result.status).toBe(2);
        expect(result.stderr).toMatch(/unsafe COMPOSE_PROJECT_NAME/i);
        expect(result.stderr).not.toContain('DOCKER_WAS_INVOKED');
      } finally {
        rmSync(fakeBin, { recursive: true, force: true });
      }
    },
  );
});
