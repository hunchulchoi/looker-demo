export type FailureClass = 'retryable' | 'terminal';

export interface FailureLike {
  statusCode?: number;
  code?: string;
  name?: string;
  cause?: unknown;
}

export function classifyFailure(error: FailureLike): FailureClass {
  if (isRetryableFailure(error)) return 'retryable';
  if (typeof error.cause === 'object' && error.cause !== null) {
    return classifyFailure(error.cause as FailureLike);
  }
  return 'terminal';
}

function isRetryableFailure(error: FailureLike): boolean {
  if (
    error.statusCode === 408 ||
    error.statusCode === 429 ||
    (error.statusCode !== undefined && error.statusCode >= 500) ||
    error.name === 'AbortError' ||
    error.code === 'ABORT_ERR' ||
    error.code === 'ETIMEDOUT' ||
    error.code === 'ECONNRESET' ||
    error.code === 'ECONNREFUSED' ||
    error.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    error.code === 'UND_ERR_HEADERS_TIMEOUT'
  ) {
    return true;
  }
  return false;
}

export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = 5_000 * 3 ** Math.max(0, attempt - 1);
  return Math.round(base * (1 + Math.min(1, Math.max(0, random())) * 0.1));
}

export interface RetryOptions {
  maxAttempts?: number;
  random?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

export class RetryExhaustedError extends Error {
  public readonly statusCode?: number;

  constructor(
    public readonly cause: unknown,
    public readonly attempts: number,
  ) {
    super(cause instanceof Error ? cause.message : 'Retry attempts exhausted');
    this.name = 'RetryExhaustedError';
    if (
      typeof cause === 'object' &&
      cause !== null &&
      'statusCode' in cause &&
      typeof cause.statusCode === 'number'
    ) {
      this.statusCode = cause.statusCode;
    }
  }
}

const defaultSleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function retry<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {},
): Promise<{ value: T; attempts: number }> {
  const maxAttempts = options.maxAttempts ?? 4;
  const sleep = options.sleep ?? defaultSleep;
  let attempt = 0;

  while (attempt < maxAttempts) {
    attempt += 1;
    try {
      return { value: await operation(), attempts: attempt };
    } catch (error) {
      if (
        attempt >= maxAttempts ||
        classifyFailure(error instanceof Error ? error : {}) === 'terminal'
      ) {
        throw new RetryExhaustedError(error, attempt);
      }
      await sleep(backoffMs(attempt, options.random));
    }
  }

  throw new Error('Retry attempts exhausted');
}
