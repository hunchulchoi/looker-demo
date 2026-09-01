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

function isConcreteRepositoryPath(value) {
  if (!value || /[\s*?\[\]~]/.test(value)) return false;
  return value.includes('/') || value.includes('.') || value === 'Dockerfile';
}
