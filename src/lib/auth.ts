import { jwtVerify, SignJWT } from 'jose';
import type { Context } from 'hono';
import { z } from 'zod';

const COOKIE_NAME = 'session';

let _secret: Uint8Array | null = null;
function getSecret(): Uint8Array {
  if (!_secret) {
    const raw = process.env.AUTH_SECRET;
    if (!raw || raw.length < 32) {
      throw new Error('AUTH_SECRET environment variable must be set (min 32 chars).');
    }
    _secret = new TextEncoder().encode(raw);
  }
  return _secret;
}

export function _resetSecretCache(): void {
  _secret = null;
}

const JwtPayloadSchema = z.object({
  uid: z.string().min(1).max(128),
  username: z.string().min(1).max(100),
  name: z.string().max(200).optional().default(''),
  avatar: z.string().max(2048).optional().default(''),
});

export interface AuthUser {
  uid: string;
  username: string;
  name: string;
  avatar: string;
}

export interface AuthResult {
  authenticated: boolean;
  uid: string | null;
  error?: string;
}

export async function createSessionToken(user: AuthUser): Promise<string> {
  return new SignJWT({ uid: user.uid, username: user.username, name: user.name, avatar: user.avatar })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('7d')
    .sign(getSecret());
}

export async function verifyAuth(c: Context): Promise<AuthResult> {
  // Check Bearer token first, then cookie
  const authHeader = c.req.header('Authorization');
  const headerToken = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1];
  const cookieHeader = c.req.header('Cookie');
  const cookieToken = parseCookie(cookieHeader, COOKIE_NAME);
  const token = headerToken || cookieToken;

  if (!token) {
    return { authenticated: false, uid: null };
  }

  try {
    const { payload } = await jwtVerify(token, getSecret());
    const parsed = JwtPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      return { authenticated: false, uid: null, error: 'Malformed session token.' };
    }
    return { authenticated: true, uid: parsed.data.uid };
  } catch {
    return { authenticated: false, uid: null, error: 'Invalid or expired session.' };
  }
}

export async function getSessionUser(c: Context): Promise<AuthUser | null> {
  const authHeader = c.req.header('Authorization');
  const headerToken = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1];
  const cookieHeader = c.req.header('Cookie');
  const cookieToken = parseCookie(cookieHeader, COOKIE_NAME);
  const token = headerToken || cookieToken;

  if (!token) return null;

  try {
    const { payload } = await jwtVerify(token, getSecret());
    const parsed = JwtPayloadSchema.safeParse(payload);
    if (!parsed.success) return null;
    return {
      uid: parsed.data.uid,
      username: parsed.data.username,
      name: parsed.data.name || parsed.data.username,
      avatar: parsed.data.avatar,
    };
  } catch {
    return null;
  }
}

export function requireAuth(authResult: AuthResult): asserts authResult is AuthResult & { authenticated: true; uid: string } {
  if (!authResult.authenticated) {
    throw new AuthError('UNAUTHORIZED', 'Missing or invalid auth token.');
  }
}

export class AuthError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'AuthError';
  }
}

function parseCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return match?.[1];
}
