import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

describe('Traefik production routing', () => {
  it('routes /grafana to Grafana and root/admin/looker to the operations app', async () => {
    const compose = await readFile(join(process.cwd(), 'compose.traefik.yml'), 'utf8');

    expect(compose).toContain('traefik_default');
    expect(compose).toMatch(/Host\(`looker-demo\.devfor\.link`\)/);
    expect(compose).toMatch(/PathPrefix\(`\/grafana`\)/);
    expect(compose).toMatch(/looker-demo-grafana\.loadbalancer\.server\.port=3000/);
    expect(compose).toMatch(/looker-demo-app\.loadbalancer\.server\.port=3000/);
    expect(compose).toMatch(/looker-demo-app\.priority=100/);
    expect(compose).toMatch(/looker-demo-grafana\.priority=200/);
  });

  it('keeps direct host ports on loopback and enables secure admin cookies', async () => {
    const compose = await readFile(join(process.cwd(), 'docker-compose.yml'), 'utf8');
    const production = await readFile(join(process.cwd(), 'compose.traefik.yml'), 'utf8');

    expect(compose).toMatch(/APP_HOST_BIND:-127\.0\.0\.1/);
    expect(compose).toMatch(/GRAFANA_HOST_BIND:-127\.0\.0\.1/);
    expect(production).toMatch(/ADMIN_SECURE_COOKIES:\s*"true"/);
  });
});
