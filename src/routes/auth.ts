import { Hono } from 'hono';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { createSessionToken, getSessionUser, AuthError } from '../lib/auth.js';

export const authRoutes = new Hono();

// One-time exchange codes: code -> { jwt, expiresAt }
const exchangeCodes = new Map<string, { jwt: string; expiresAt: number }>();

// Clean up expired codes every 60 seconds
setInterval(() => {
  const now = Date.now();
  for (const [code, entry] of exchangeCodes) {
    if (now > entry.expiresAt) exchangeCodes.delete(code);
  }
}, 60_000).unref();

const GitHubTokenSchema = z.object({
  access_token: z.string().min(1),
});

const GitHubUserSchema = z.object({
  id: z.number(),
  login: z.string(),
  name: z.string().nullable().optional(),
});

authRoutes.get('/login', (c) => {
  const clientId = process.env.GITHUB_CLIENT_ID;
  if (!clientId) {
    return c.json({ error: { code: 'OAUTH_NOT_CONFIGURED', message: 'GitHub OAuth not configured.' } }, 500);
  }

  const state = randomBytes(32).toString('hex');
  const origin = c.req.header('origin') || c.req.header('referer') || '';
  const frontendUrl = process.env.FRONTEND_URL || origin;
  const redirectUri = new URL('/api/auth/callback', c.req.url).toString();

  const params = new URLSearchParams({
    client_id: clientId,
    scope: 'read:user',
    redirect_uri: redirectUri,
    state,
  });

  const response = c.redirect('https://github.com/login/oauth/authorize?' + params.toString());
  // Set state cookie for CSRF protection
  const secure = process.env.NODE_ENV === 'production';
  response.headers.append('Set-Cookie',
    `oauth_state=${state}; HttpOnly; ${secure ? 'Secure; ' : ''}SameSite=Lax; Max-Age=600; Path=/`
  );

  return response;
});

authRoutes.get('/callback', async (c) => {
  const code = c.req.query('code');
  const state = c.req.query('state');
  const cookieHeader = c.req.header('Cookie');
  const storedState = parseCookie(cookieHeader, 'oauth_state');

  const frontendUrl = process.env.FRONTEND_URL || '';

  function clearStateAndRedirect(errorCode: string) {
    const redirectUrl = frontendUrl ? `${frontendUrl}/?error=${errorCode}` : `/?error=${errorCode}`;
    const response = c.redirect(redirectUrl);
    response.headers.append('Set-Cookie', 'oauth_state=; Max-Age=0; Path=/');
    return response;
  }

  if (!state || !storedState || state !== storedState) {
    return clearStateAndRedirect('invalid_state');
  }

  if (!code) {
    return clearStateAndRedirect('no_code');
  }

  const redirectUri = new URL('/api/auth/callback', c.req.url).toString();

  let tokenData: unknown;
  try {
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        client_id: process.env.GITHUB_CLIENT_ID,
        client_secret: process.env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri,
      }),
    });
    if (!tokenRes.ok) {
      return clearStateAndRedirect('auth_failed');
    }
    tokenData = await tokenRes.json();
  } catch {
    return clearStateAndRedirect('auth_failed');
  }

  const tokenParsed = GitHubTokenSchema.safeParse(tokenData);
  if (!tokenParsed.success) {
    return clearStateAndRedirect('auth_failed');
  }

  let userData: unknown;
  try {
    const userRes = await fetch('https://api.github.com/user', {
      headers: { Authorization: 'Bearer ' + tokenParsed.data.access_token },
    });
    if (!userRes.ok) {
      return clearStateAndRedirect('profile_failed');
    }
    userData = await userRes.json();
  } catch {
    return clearStateAndRedirect('profile_failed');
  }

  const userParsed = GitHubUserSchema.safeParse(userData);
  if (!userParsed.success) {
    return clearStateAndRedirect('profile_failed');
  }

  const ghUser = userParsed.data;
  const sessionToken = await createSessionToken({
    uid: String(ghUser.id),
    username: ghUser.login,
    name: ghUser.name || ghUser.login,
    avatar: `https://github.com/${ghUser.login}.png`,
  });

  // Generate a one-time exchange code instead of putting the JWT in the URL
  const exchangeCode = randomBytes(32).toString('hex');
  exchangeCodes.set(exchangeCode, {
    jwt: sessionToken,
    expiresAt: Date.now() + 60_000, // 60 second TTL
  });

  const redirectTarget = frontendUrl
    ? `${frontendUrl}/app/compose?code=${exchangeCode}`
    : `/app/compose?code=${exchangeCode}`;
  const response = c.redirect(redirectTarget);
  response.headers.append('Set-Cookie', 'oauth_state=; Max-Age=0; Path=/');

  return response;
});

authRoutes.post('/logout', (c) => {
  return c.json({ ok: true });
});

// POST /api/auth/exchange — exchange a one-time code for a session token
authRoutes.post('/exchange', async (c) => {
  const body = await c.req.json().catch(() => null);
  const code = body?.code;
  if (!code || typeof code !== 'string') {
    return c.json({ error: { code: 'INVALID_REQUEST', message: 'Missing exchange code.' } }, 400);
  }

  const entry = exchangeCodes.get(code);
  if (!entry || Date.now() > entry.expiresAt) {
    exchangeCodes.delete(code);
    return c.json({ error: { code: 'INVALID_CODE', message: 'Invalid or expired exchange code.' } }, 400);
  }

  // Single-use: delete immediately
  exchangeCodes.delete(code);
  return c.json({ token: entry.jwt });
});

authRoutes.get('/me', async (c) => {
  const user = await getSessionUser(c);
  if (!user) {
    return c.json({ user: null });
  }
  return c.json({ user });
});

function parseCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return match?.[1];
}
