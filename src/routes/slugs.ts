import { Hono } from 'hono';
import { validateSlugFormat } from 'urlist-shared';
import { isSlugAvailable, resolveSlug } from '../lib/rtdb.js';
import { checkRateLimit, getClientIp, RATE_LIMITS } from '../lib/rate-limiter.js';

export const slugsRoutes = new Hono();

slugsRoutes.get('/:slug', async (c) => {
  const ip = getClientIp(c);
  const rateCheck = await checkRateLimit(ip, RATE_LIMITS.slugCheck);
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

  const rawSlug = c.req.param('slug');
  const slug = decodeURIComponent(rawSlug);

  const validation = validateSlugFormat(slug);
  if (!validation.valid) {
    return c.json(
      { error: { code: 'INVALID_SLUG_FORMAT', message: validation.error || 'Invalid slug format.' } },
      400,
    );
  }

  const available = await isSlugAvailable(slug);
  return c.json({ slug, available });
});

// GET /api/slugs/:slug/resolve - resolve slug to listId (for server-side rendering)
slugsRoutes.get('/:slug/resolve', async (c) => {
  const ip = getClientIp(c);
  const rateCheck = await checkRateLimit(ip, RATE_LIMITS.slugCheck);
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

  const rawSlug = c.req.param('slug');
  const slug = decodeURIComponent(rawSlug);

  const listId = await resolveSlug(slug);
  if (!listId) {
    return c.json({ error: { code: 'SLUG_NOT_FOUND', message: 'No list found for this slug.' } }, 404);
  }

  return c.json({ slug, id: listId });
});
