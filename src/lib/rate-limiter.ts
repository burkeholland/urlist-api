import { createHash } from 'crypto';
import type { Context } from 'hono';

interface RateLimitConfig {
  endpoint: string;
  limit: number;
  windowSeconds: number;
}

export const RATE_LIMITS = {
  publishAnonymous: { endpoint: 'publish-anon', limit: 10, windowSeconds: 3600 },
  publishAuthenticated: { endpoint: 'publish-auth', limit: 100, windowSeconds: 3600 },
  ogScrape: { endpoint: 'og-scrape', limit: 60, windowSeconds: 3600 },
  slugCheck: { endpoint: 'slug-check', limit: 120, windowSeconds: 3600 },
  validationError: { endpoint: 'validation-error', limit: 60, windowSeconds: 3600 },
} satisfies Record<string, RateLimitConfig>;

function hashIp(ip: string): string {
  return createHash('sha256').update(ip).digest('hex').slice(0, 16);
}

function getWindowKey(windowSeconds: number): string {
  const now = Math.floor(Date.now() / 1000);
  const window = Math.floor(now / windowSeconds);
  return String(window);
}

export function getClientIp(c: Context): string {
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return '0.0.0.0';
}

const store = new Map<string, { count: number; windowKey: string; createdAt: number }>();

setInterval(() => {
  const now = Math.floor(Date.now() / 1000);
  for (const [key, entry] of store) {
    if (now - entry.createdAt > 7200) {
      store.delete(key);
    }
  }
}, 5 * 60 * 1000).unref();

export async function checkRateLimit(
  ip: string,
  config: RateLimitConfig,
): Promise<{ allowed: boolean; retryAfter?: number }> {
  const ipHash = hashIp(ip);
  const windowKey = getWindowKey(config.windowSeconds);
  const storeKey = config.endpoint + ':' + ipHash + ':' + windowKey;

  const entry = store.get(storeKey);
  if (entry && entry.windowKey === windowKey) {
    if (entry.count >= config.limit) {
      return { allowed: false, retryAfter: config.windowSeconds };
    }
    entry.count++;
    return { allowed: true };
  }

  store.set(storeKey, { count: 1, windowKey, createdAt: Math.floor(Date.now() / 1000) });
  return { allowed: true };
}
