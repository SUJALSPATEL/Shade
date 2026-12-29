import type { Principal } from '@shade/shared';
import { verifiedClientAddress } from './client-address.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config/env.js';
import { principalForApiKey } from '../db/repositories/api-keys.js';
import type { DocumentOwner } from '../db/repositories/documents.js';
import { errors } from '../http/errors.js';
import { createSession, resolvePrincipal } from './sessions.js';

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal;
    clientAddress: string;
  }
}

/** Someone we know nothing about yet. Owns nothing; becomes a session on first upload. */
const visitor = (): Principal => ({
  kind: 'ANONYMOUS',
  userId: null,
  sessionId: null,
  email: null,
  name: null,
  jobsRemaining: config.auth.anonymousJobQuota,
});

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Resolves who is asking: an API key (`Authorization: Bearer shade_…`), a
 * session cookie, or a visitor. Reading never creates a session, so probes and
 * crawlers leave no trace in the database.
 */
export function registerAuth(app: FastifyInstance): void {
  app.decorateRequest('principal', null as unknown as Principal);
  app.addHook('onRequest', async (request, reply) => {
    request.principal = visitor();
    const address = singleHeader(request.headers['x-shade-client-address']);
    const signature = singleHeader(request.headers['x-shade-client-address-signature']);
    request.clientAddress = verifiedClientAddress(address, signature, config.api.clientAddressSecret, request.ip);
    if (request.url.startsWith('/api/internal/') || request.url.startsWith('/api/health')) return;

    const authorization = request.headers.authorization;
    if (authorization) {
      const key = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
      const principal = key ? await principalForApiKey(key) : null;
      if (!principal) throw errors.unauthenticated('This API key is not valid. It may have been revoked or have expired.');
      request.principal = principal;
      return;
    }

    const token = request.cookies?.[config.auth.cookieName];
    if (!token) return;
    assertSameSite(request);
    const principal = await resolvePrincipal(token);
    if (principal) request.principal = principal;
    else clearSessionCookie(reply);
  });
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? undefined : value;
}

/** Cookies are sent by any page; a state change must come from one of our own origins. */
function assertSameSite(request: FastifyRequest): void {
  const { origin } = request.headers;
  if (SAFE_METHODS.has(request.method) || !origin) return;
  if (config.api.corsOrigins.includes(origin) || origin === new URL(config.api.publicUrl).origin) return;
  throw errors.forbidden('This request came from an origin that is not allowed.');
}

/** Gives a visitor a session, so what they upload stays theirs. */
export async function ensureSession(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (request.principal.userId || request.principal.sessionId) return;
  const issued = await createSession({ kind: 'ANONYMOUS' }, request.headers['user-agent'] ?? null);
  setSessionCookie(reply, issued.token, issued.expiresAt);
  request.principal = { ...request.principal, sessionId: issued.sessionId };
}

const cookieOptions = () => ({
  path: '/',
  httpOnly: true,
  sameSite: config.auth.cookieSameSite,
  secure: config.isProduction || config.auth.cookieSameSite === 'none',
});

export function setSessionCookie(reply: FastifyReply, token: string, expiresAt: Date): void {
  reply.setCookie(config.auth.cookieName, token, { ...cookieOptions(), expires: expiresAt });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(config.auth.cookieName, cookieOptions());
}

export function requireUser(request: FastifyRequest): string {
  if (!request.principal.userId) throw errors.unauthenticated();
  return request.principal.userId;
}

/** For account settings: an API key must not be able to mint or revoke keys. */
export function requireSignedInUser(request: FastifyRequest): string {
  const userId = requireUser(request);
  if (!request.principal.sessionId) throw errors.forbidden('Sign in on the website to manage API keys.');
  return userId;
}

export function ownerOf(request: FastifyRequest): DocumentOwner {
  const { userId, sessionId } = request.principal;
  return userId ? { userId, sessionId: null } : { userId: null, sessionId };
}
