import { spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { verifyAdminPassword } from '../../src/admin/auth.js';

describe('admin password hash CLI', () => {
  it('prints a complete single-quoted Compose-safe assignment that authenticates', async () => {
    const password = 'correct $ horse # battery & staple';
    const result = spawnSync(process.execPath, ['scripts/admin-password-hash.mjs'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, ADMIN_PASSWORD: password },
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    const match = /^ADMIN_PASSWORD_HASH='(scrypt\$[^'$\n]+\$[^'$\n]+)'\n$/.exec(result.stdout);
    expect(match).not.toBeNull();
    await expect(verifyAdminPassword(password, match![1])).resolves.toBe(true);
  });
});
