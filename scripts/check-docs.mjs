import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import {
  validateCutoverSafety,
  validateImplementationEvidence,
  validateRecoveryDatabasePersistence,
  validateRolePasswordRotation,
} from './docs-evidence.mjs';

const requiredDocuments = [
  'README.md',
  'docs/system-architecture.md',
  'docs/requirements.md',
  'docs/data-integration.md',
  'docs/operations.md',
  'docs/non-developer-guide.md',
  'docs/storage-reporting-strategy.md',
  'docs/project-timeline-and-tco.md',
  'THIRD_PARTY_NOTICES.md',
];

for (const file of requiredDocuments) {
  if (!existsSync(file) || statSync(file).size === 0) fail(`required delivery document is missing or empty: ${file}`);
}

for (const file of requiredDocuments) checkLocalLinks(file);
checkTraceability();
checkRequiredScope();
checkDirectDependencyNotices();
validateCutoverSafety(readFileSync('docs/data-integration.md', 'utf8'));
validateRecoveryDatabasePersistence(readFileSync('docs/operations.md', 'utf8'));
validateRolePasswordRotation(readFileSync('docs/operations.md', 'utf8'));

console.log(`PASS: ${requiredDocuments.length} required delivery documents exist and local links resolve`);
console.log('PASS: R-01..R-21 each map concrete implementation paths and exact verification commands');
console.log('PASS: scope, handoff, DR, estimate, and direct-license topics are documented');
console.log('PASS: vendor cutover gates Mock catalogue absence and approved master-data joins before approval, with rollback evidence before Mock restart');
console.log('PASS: recovery database persistence and ordered application/reader role rotation are executable');

function checkLocalLinks(file) {
  const markdown = readFileSync(file, 'utf8');
  for (const match of markdown.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const link = match[1];
    if (/^[a-z]+:/i.test(link)) continue;
    const [pathPart, fragmentPart] = link.split('#', 2);
    const target = pathPart ? resolve(dirname(file), decodeURIComponent(pathPart)) : resolve(file);
    if (!existsSync(target)) fail(`${file} contains a broken local link: ${match[1]}`);
    if (fragmentPart && !markdownAnchors(readFileSync(target, 'utf8')).has(decodeURIComponent(fragmentPart))) {
      fail(`${file} contains a broken local heading link: ${match[1]}`);
    }
  }
}

function markdownAnchors(markdown) {
  const anchors = new Set();
  const occurrences = new Map();
  for (const line of markdown.split('\n')) {
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)?.[1];
    if (!heading) continue;
    const base = heading
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[`*_~]/g, '')
      .toLocaleLowerCase('en-US')
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .trim()
      .replace(/\s+/g, '-');
    const occurrence = occurrences.get(base) ?? 0;
    occurrences.set(base, occurrence + 1);
    anchors.add(occurrence === 0 ? base : `${base}-${occurrence}`);
  }
  return anchors;
}

function checkTraceability() {
  const requirements = readFileSync('docs/requirements.md', 'utf8');
  const rows = requirements.split('\n').filter((line) => /^\| R-\d{2} \|/.test(line));
  const expected = Array.from({ length: 21 }, (_, index) => `R-${String(index + 1).padStart(2, '0')}`);
  const actual = rows.map((row) => row.split('|')[1].trim());
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail(`requirements traceability IDs differ: ${actual.join(', ')}`);
  }
  for (const row of rows) {
    const cells = row.split('|').slice(1, -1).map((cell) => cell.trim());
    validateImplementationEvidence(cells[0], cells[2] ?? '');
    const verification = cells[3] ?? '';
    const commands = [...verification.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    if (!commands.some(isExecutableCommand)) {
      fail(`${cells[0]} verification cell lacks an exact executable command`);
    }
  }
}

function isExecutableCommand(command) {
  return /^(?:[A-Z_]+=(?:'[^']*'|"[^"]*"|\S+)\s+)*(?:bash|docker compose|git|node|npm|scripts\/)[\s/]/.test(command);
}

function checkRequiredScope() {
  const corpus = requiredDocuments.map((file) => readFileSync(file, 'utf8')).join('\n');
  for (const required of [
    'RBAC', 'Google Workspace SSO', '비상 CSV', 'Grafana OSS', '500만~1,000만 원', '2~4주',
    'sourceSystem', 'scripts/restore.sh --confirm', 'Grafana 상태 백업', '소스 소유', '보장 가격',
    'scripts/grafana-reset-admin.sh', '원천 혼합 금지', 'raw_records/quarantined_records', '자동 삭제하지 않는다',
  ]) {
    if (!corpus.includes(required)) fail(`required delivery topic is missing: ${required}`);
  }
}

function checkDirectDependencyNotices() {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const lockfile = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  const notices = readFileSync('THIRD_PARTY_NOTICES.md', 'utf8');
  const direct = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})];
  for (const name of direct) {
    const entry = lockfile.packages?.[`node_modules/${name}`];
    if (!entry?.version || !entry?.license) fail(`lockfile license metadata is missing: ${name}`);
    if (!notices.includes(name) || !notices.includes(entry.version) || !notices.includes(entry.license)) {
      fail(`third-party notice differs from lockfile metadata: ${name}@${entry.version} ${entry.license}`);
    }
  }
}

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
