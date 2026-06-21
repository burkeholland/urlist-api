import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { healthRoutes } from './routes/health.js';
import { authRoutes } from './routes/auth.js';
import { listsRoutes } from './routes/lists.js';
import { analyticsRoutes } from './routes/analytics.js';
import { slugsRoutes } from './routes/slugs.js';
import { ogRoutes } from './routes/og.js';

const app = new Hono();

// CORS — allow frontend origin
const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3030';
app.use('*', cors({
  origin: frontendUrl,
  allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
  maxAge: 86400,
}));

// Mount routes under /api to match existing URL structure
app.route('/api/health', healthRoutes);
app.route('/api/auth', authRoutes);
app.route('/api/lists', listsRoutes);
app.route('/api/analytics', analyticsRoutes);
app.route('/api/slugs', slugsRoutes);
app.route('/api/og', ogRoutes);

const port = Number(process.env.PORT) || 3040;

console.log(`Urlist API listening on http://localhost:${port}`);

serve({ fetch: app.fetch, port });

export default app;
