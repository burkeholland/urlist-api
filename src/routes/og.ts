import { Hono } from 'hono';
import { z } from 'zod';
import { scrapeOgMetadata } from '../lib/og-scraper.js';
import { normalizeUrl } from 'urlist-shared';
import { checkRateLimit, getClientIp, RATE_LIMITS } from '../lib/rate-limiter.js';

export const ogRoutes = new Hono();

const RequestSchema = z.object({
  url: z.string().min(1),
});

ogRoutes.post('/', async (c) => {
  const ip = getClientIp(c);
  const rateCheck = await checkRateLimit(ip, RATE_LIMITS.ogScrape);
  if (!rateCheck.allowed) {
    return c.json(
      {
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many requests. Please try again later.',
          retryAfter: rateCheck.retryAfter,
        },
      },
      429,
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = RequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: { code: 'INVALID_URL', message: 'A valid URL is required.' } }, 400);
  }

  const normalized = normalizeUrl(parsed.data.url);
  if (!normalized.valid) {
    return c.json(
      { error: { code: 'INVALID_URL', message: normalized.error || 'Invalid URL.' } },
      400,
    );
  }

  const metadata = await scrapeOgMetadata(normalized.url);
  return c.json(metadata);
});
