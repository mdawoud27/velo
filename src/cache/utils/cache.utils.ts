import { Request } from 'express';
import { CACHE_KEY_PREFIX, CACHE_NO_ORG_SCOPE } from '../constants';
import { AuthenticatedUser } from '../interfaces';
import { AuthedRequest } from '../types';

export function buildScopedCacheKey(request: AuthedRequest): string | null {
  const userId = request.user?.sub;
  if (!userId) {
    return null;
  }

  const paramOrgId = typeof request.params?.orgId === 'string' ? request.params.orgId : undefined;
  const orgScope = paramOrgId || request.user?.orgId || CACHE_NO_ORG_SCOPE;
  return `${CACHE_KEY_PREFIX}:${userId}:${orgScope}:${request.method}:${request.originalUrl}`;
}

export function requireParam(req: Request, key: string): string {
  const value = req.params[key];

  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Expected route param "${key}" to be a non-empty string`);
  }

  return value;
}

export function requireUser(req: Request): AuthenticatedUser {
  const user = req.user as AuthenticatedUser | undefined;
  if (!user?.sub) {
    throw new Error('Expected authenticated user on request');
  }
  return user;
}
