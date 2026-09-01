import { randomBytes, scryptSync } from 'node:crypto';

const password = process.env.ADMIN_PASSWORD;
if (!password) {
  console.error('ADMIN_PASSWORD is required');
  process.exitCode = 1;
} else {
  const salt = randomBytes(16).toString('base64url');
  const digest = scryptSync(password, salt, 64).toString('base64url');
  process.stdout.write(`ADMIN_PASSWORD_HASH='scrypt$${salt}$${digest}'\n`);
}
