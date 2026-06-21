import { Hono } from 'hono';
import { verifyAuth, requireAuth, AuthError } from '../lib/auth.js';
import { getUserListIds } from '../lib/rtdb.js';
import { getGlobalAnalytics } from '../lib/analytics.js';

export const analyticsRoutes = new Hono();

analyticsRoutes.get('/', async (c) => {
  try {
    const authResult = await verifyAuth(c);
    requireAuth(authResult);

    const listIds = await getUserListIds(authResult.uid!);

    const from = c.req.query('from') ? Number(c.req.query('from')) : undefined;
    const to = c.req.query('to') ? Number(c.req.query('to')) : undefined;

    const analytics = await getGlobalAnalytics(listIds, from, to);
    return c.json(analytics);
  } catch (error) {
    if (error instanceof AuthError) {
      return c.json({ error: { code: error.code, message: error.message } }, 401);
    }
    throw error;
  }
});
