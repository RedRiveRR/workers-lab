import { cache } from 'sdk';

/**
 * Hits on `key` in the current fixed window, this one included, on the atomic `cache.incr`. `cache` may drop a
 * value when it is full, which resets a window early; a refusal by the store counts as over every limit
 * (fail closed).
 */
export async function hits(key, windowSec = 60) {
  try {
    return await cache.incr(`rl:${key}`, 1, { ttl: windowSec });
  } catch {
    return Infinity;
  }
}

/** True while `key` is still under `limit` in the current window. */
export async function rateLimit(key, limit = 20, windowSec = 60) {
  return (await hits(key, windowSec)) <= limit;
}
