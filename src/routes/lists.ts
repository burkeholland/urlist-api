import { Hono } from 'hono';
import { verifyAuth, requireAuth, AuthError } from '../lib/auth.js';
import {
  validateSlugFormat,
  generateSlug,
  generateListId,
  generateLinkId,
  normalizeUrl,
  isValidHttpUrl,
  CreateListSchema,
  sanitizeText,
  MAX_OG_TITLE_LENGTH,
  MAX_OG_DESCRIPTION_LENGTH,
  MAX_OG_SITE_NAME_LENGTH,
  UpdateListSchema,
} from 'urlist-shared';
import {
  reserveSlug,
  cleanupFailedPublish,
  createList,
  getUserListIds,
  getListsWithLinks,
  getList,
  getListWithLinks,
  updateList,
  deleteList,
} from '../lib/rtdb.js';
import { getListAnalyticsSummary, getListAnalytics, recordPageView, recordLinkClick, hashVisitorId } from '../lib/analytics.js';
import { checkRateLimit, getClientIp, RATE_LIMITS } from '../lib/rate-limiter.js';
import { log } from '../lib/logger.js';
import type { TrackEventPayload } from 'urlist-shared';

export const listsRoutes = new Hono();

// GET /api/lists - get user's lists
listsRoutes.get('/', async (c) => {
  const authResult = await verifyAuth(c);
  if (!authResult.authenticated || !authResult.uid) {
    return c.json(
      { error: { code: 'UNAUTHORIZED', message: 'Sign in to view your lists.' } },
      401,
    );
  }

  const listIds = await getUserListIds(authResult.uid);
  const lists = await getListsWithLinks(listIds);

  const includeStats = c.req.query('includeStats') === 'true';

  if (includeStats) {
    const listsWithStats = await Promise.all(
      lists.map(async (list) => {
        const stats = await getListAnalyticsSummary(list.slug).catch(() => ({
          totalViews: 0,
          totalClicks: 0,
        }));
        return { ...list, stats };
      }),
    );
    return c.json({ data: listsWithStats });
  }

  return c.json({ data: lists });
});

// POST /api/lists - publish new list
listsRoutes.post('/', async (c) => {
  const ip = getClientIp(c);
  const authResult = await verifyAuth(c);

  const rateConfig = authResult.authenticated
    ? RATE_LIMITS.publishAuthenticated
    : RATE_LIMITS.publishAnonymous;
  const rateCheck = await checkRateLimit(
    authResult.authenticated ? authResult.uid! : ip,
    rateConfig,
  );
  if (!rateCheck.allowed) {
    return c.json(
      {
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many publish requests. Try again later.',
          retryAfter: rateCheck.retryAfter,
        },
      },
      429,
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = CreateListSchema.safeParse(body);
  if (!parsed.success) {
    const firstError = parsed.error.issues[0];
    let code = 'INVALID_REQUEST';
    const message = firstError?.message || 'Invalid request body.';

    if (firstError?.path?.includes('links')) {
      if (firstError.message.includes('at least')) {
        code = 'NO_LINKS';
      } else if (firstError.message.includes('maximum')) {
        code = 'TOO_MANY_LINKS';
      }
    }

    return c.json({ error: { code, message } }, 400);
  }

  const { description, links } = parsed.data;
  const isCustomSlug = !!parsed.data.slug;
  let slug = parsed.data.slug || '';

  if (description.length > 280) {
    return c.json(
      { error: { code: 'DESCRIPTION_TOO_LONG', message: 'Description exceeds 280 characters.' } },
      400,
    );
  }

  if (isCustomSlug) {
    const slugValidation = validateSlugFormat(slug);
    if (!slugValidation.valid) {
      return c.json(
        { error: { code: 'INVALID_SLUG_FORMAT', message: slugValidation.error || 'Invalid slug format.' } },
        400,
      );
    }
  }

  for (const link of links) {
    const urlResult = normalizeUrl(link.url);
    if (!urlResult.valid) {
      return c.json({ error: { code: 'INVALID_URL', message: `Invalid URL: ${link.url}` } }, 400);
    }
    link.url = urlResult.url;
  }

  const listId = generateListId();
  let reserved = false;

  if (isCustomSlug) {
    reserved = await reserveSlug(slug, listId);
    if (!reserved) {
      return c.json(
        { error: { code: 'SLUG_TAKEN', message: `The vanity URL '${slug}' is already in use. Please choose another.` } },
        409,
      );
    }
  } else {
    const MAX_SLUG_RETRIES = 5;
    for (let attempt = 0; attempt < MAX_SLUG_RETRIES; attempt++) {
      slug = generateSlug();
      reserved = await reserveSlug(slug, listId);
      if (reserved) break;
    }
    if (!reserved) {
      return c.json(
        { error: { code: 'SLUG_GENERATION_FAILED', message: 'Could not generate a unique URL. Please try again.' } },
        500,
      );
    }
  }

  const sanitizedLinks = links.map((link) => ({
    id: generateLinkId(),
    url: link.url,
    position: link.position,
    pinned: link.pinned ?? false,
    ogTitle: sanitizeText(link.ogTitle, MAX_OG_TITLE_LENGTH),
    ogDescription: sanitizeText(link.ogDescription, MAX_OG_DESCRIPTION_LENGTH),
    ogImage: link.ogImage && isValidHttpUrl(link.ogImage) ? link.ogImage : null,
    ogSiteName: sanitizeText(link.ogSiteName, MAX_OG_SITE_NAME_LENGTH),
  }));

  try {
    await createList({
      listId,
      slug,
      description: description.slice(0, 280),
      ownerId: authResult.uid,
      links: sanitizedLinks,
    });
  } catch (error) {
    await cleanupFailedPublish({ listId, slug, ownerId: authResult.uid });
    log({
      level: 'error',
      message: 'List creation failed, artifacts compensated',
      service: 'api-lists',
      data: { listId, slug, error: String(error) },
    });
    throw error;
  }

  log({
    level: 'info',
    message: 'List published',
    service: 'api-lists',
    data: { listId, slug, linkCount: links.length, anonymous: !authResult.authenticated },
  });

  return c.json({ listId, slug, publicUrl: `/${slug}`, createdAt: Date.now() }, 201);
});

// GET /api/lists/:listId
listsRoutes.get('/:listId', async (c) => {
  const listId = c.req.param('listId');
  const listWithLinks = await getListWithLinks(listId);

  if (!listWithLinks) {
    return c.json({ error: { code: 'LIST_NOT_FOUND', message: 'No list exists with this ID.' } }, 404);
  }

  return c.json(listWithLinks);
});

// PATCH /api/lists/:listId
listsRoutes.patch('/:listId', async (c) => {
  const listId = c.req.param('listId');

  try {
    const authResult = await verifyAuth(c);
    requireAuth(authResult);

    const list = await getList(listId);
    if (!list) {
      return c.json({ error: { code: 'LIST_NOT_FOUND', message: 'List does not exist.' } }, 404);
    }

    if (list.ownerId !== authResult.uid) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'You are not the owner of this list.' } }, 403);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateListSchema.safeParse(body);
    if (!parsed.success) {
      const hasUpdatedAt = body && typeof body === 'object' && 'updatedAt' in body;
      if (!hasUpdatedAt) {
        return c.json(
          { error: { code: 'MISSING_UPDATED_AT', message: 'updatedAt field is required for optimistic concurrency.' } },
          400,
        );
      }
      return c.json(
        { error: { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message || 'Invalid request.' } },
        400,
      );
    }

    const { description, updatedAt, links } = parsed.data;

    if (list.updatedAt !== updatedAt) {
      return c.json(
        { error: { code: 'CONFLICT', message: 'List was modified since your last fetch. Re-fetch and retry.' } },
        409,
      );
    }

    if (description !== undefined && description.length > 280) {
      return c.json(
        { error: { code: 'DESCRIPTION_TOO_LONG', message: 'Description exceeds 280 characters.' } },
        400,
      );
    }

    let sanitizedLinks:
      | { id: string; url: string; position: number; pinned: boolean; ogTitle: string | null; ogDescription: string | null; ogImage: string | null; ogSiteName: string | null }[]
      | undefined;

    if (links) {
      if (links.length === 0) {
        return c.json({ error: { code: 'NO_LINKS', message: 'List must contain at least one link.' } }, 400);
      }

      sanitizedLinks = [];
      for (const link of links) {
        const urlResult = normalizeUrl(link.url);
        if (!urlResult.valid) {
          return c.json({ error: { code: 'INVALID_URL', message: `Invalid URL: ${link.url}` } }, 400);
        }
        sanitizedLinks.push({
          id: link.id || generateLinkId(),
          url: urlResult.url,
          position: link.position,
          pinned: link.pinned ?? false,
          ogTitle: sanitizeText(link.ogTitle, MAX_OG_TITLE_LENGTH),
          ogDescription: sanitizeText(link.ogDescription, MAX_OG_DESCRIPTION_LENGTH),
          ogImage: link.ogImage && isValidHttpUrl(link.ogImage) ? link.ogImage : null,
          ogSiteName: sanitizeText(link.ogSiteName, MAX_OG_SITE_NAME_LENGTH),
        });
      }
    }

    const newUpdatedAt = await updateList({
      listId,
      description: description?.slice(0, 280),
      links: sanitizedLinks,
    });

    log({
      level: 'info',
      message: 'List updated',
      service: 'api-lists',
      data: { listId, hasDescriptionChange: description !== undefined, hasLinksChange: links !== undefined },
    });

    return c.json({ listId, updatedAt: newUpdatedAt });
  } catch (error) {
    if (error instanceof AuthError) {
      return c.json({ error: { code: error.code, message: error.message } }, 401);
    }
    throw error;
  }
});

// DELETE /api/lists/:listId
listsRoutes.delete('/:listId', async (c) => {
  const listId = c.req.param('listId');

  try {
    const authResult = await verifyAuth(c);
    requireAuth(authResult);

    const list = await getList(listId);
    if (!list) {
      return c.json({ error: { code: 'LIST_NOT_FOUND', message: 'List does not exist.' } }, 404);
    }

    if (list.ownerId !== authResult.uid) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'You are not the owner of this list.' } }, 403);
    }

    await deleteList({ listId, slug: list.slug, ownerId: authResult.uid });

    log({
      level: 'info',
      message: 'List deleted',
      service: 'api-lists',
      data: { listId, slug: list.slug },
    });

    return c.json({ deleted: true, listId });
  } catch (error) {
    if (error instanceof AuthError) {
      return c.json({ error: { code: error.code, message: error.message } }, 401);
    }
    throw error;
  }
});

// GET /api/lists/:listId/analytics
listsRoutes.get('/:listId/analytics', async (c) => {
  const listId = c.req.param('listId');

  try {
    const authResult = await verifyAuth(c);
    requireAuth(authResult);

    const list = await getList(listId);
    if (!list) {
      return c.json({ error: { code: 'LIST_NOT_FOUND', message: 'No list exists with this ID.' } }, 404);
    }

    if (list.ownerId !== authResult.uid) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'You are not the owner of this list.' } }, 403);
    }

    const from = c.req.query('from') ? Number(c.req.query('from')) : undefined;
    const to = c.req.query('to') ? Number(c.req.query('to')) : undefined;

    const analytics = await getListAnalytics(list.slug, listId, from, to);
    return c.json(analytics);
  } catch (error) {
    if (error instanceof AuthError) {
      return c.json({ error: { code: error.code, message: error.message } }, 401);
    }
    throw error;
  }
});

// POST /api/lists/:listId/analytics/events
listsRoutes.post('/:listId/analytics/events', async (c) => {
  const listId = c.req.param('listId');

  const list = await getList(listId);
  if (!list) {
    return c.json({ error: { code: 'LIST_NOT_FOUND', message: 'No list exists with this ID.' } }, 404);
  }

  const ip = getClientIp(c);
  const rateCheck = await checkRateLimit(ip, RATE_LIMITS.slugCheck);
  if (!rateCheck.allowed) {
    return c.json({ error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests.' } }, 429);
  }

  let body: TrackEventPayload;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: { code: 'INVALID_REQUEST', message: 'Invalid JSON body.' } }, 400);
  }

  if (body.type !== 'pageView' && body.type !== 'linkClick') {
    return c.json({ error: { code: 'INVALID_REQUEST', message: 'type must be "pageView" or "linkClick".' } }, 400);
  }

  if (body.type === 'linkClick' && !body.linkId) {
    return c.json({ error: { code: 'INVALID_REQUEST', message: 'linkId is required for linkClick events.' } }, 400);
  }

  const userAgent = c.req.header('user-agent') || '';
  const visitorId = await hashVisitorId(ip, userAgent);
  const country = c.req.header('cf-ipcountry') || null;

  try {
    if (body.type === 'pageView') {
      await recordPageView({
        slug: list.slug,
        visitorId,
        referrer: body.referrer ?? null,
        utmSource: body.utmSource ?? null,
        utmMedium: body.utmMedium ?? null,
        utmCampaign: body.utmCampaign ?? null,
        country,
      });
    } else {
      await recordLinkClick({
        slug: list.slug,
        linkId: body.linkId,
        visitorId,
        referrer: body.referrer ?? null,
      });
    }
  } catch (err) {
    log({
      level: 'error',
      message: 'Failed to record analytics event',
      service: 'analytics-events',
      data: { listId, type: body.type, error: String(err) },
    });
  }

  return c.body(null, 204);
});
