/**
 * Network failures a retry can change: a dropped or refused connection, an unreachable or down
 * network, a DNS lookup that may succeed later or timed out (`ETIMEOUT`, Node's `dns.TIMEOUT`).
 * `ENOTFOUND` is not one — the host does not exist. undici's fetch (Google's transport) raises a
 * closed socket and a slow connect under codes of its own.
 */
const TRANSIENT_NETWORK_CODES: ReadonlySet<unknown> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ETIMEOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * A timeout, by `name` (`AbortSignal.timeout`, the AWS SDK) or by string `code` (gaxios). An
 * `AbortError` is not one: it is a cancellation someone asked for, which a retry would undo.
 */
const TIMEOUT = 'TimeoutError';

/** How many `cause` levels are read: gaxios wraps fetch's `TypeError`, which wraps the socket error. */
const MAX_CAUSE_DEPTH = 2;

/** Whether `code` names a network failure a retry can change, or a timeout. */
export function isTransientNetworkCode(code: unknown): boolean {
  return TRANSIENT_NETWORK_CODES.has(code) || code === TIMEOUT;
}

/**
 * Whether `err` is a network failure or a timeout, which another attempt may get past — read on the
 * error and its first two `cause` levels. A programming error, a refusal or an unknown host is not:
 * retrying it only delays the same failure (#323).
 */
export function isTransientNetworkError(err: unknown): boolean {
  let current = err;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && typeof current === 'object' && current !== null; depth++) {
    // Narrowed from `object`: only these three fields are read, and each is compared, not used.
    const { code, name, cause } = current as { code?: unknown; name?: unknown; cause?: unknown };
    if (isTransientNetworkCode(code) || name === TIMEOUT) return true;
    current = cause;
  }
  return false;
}
