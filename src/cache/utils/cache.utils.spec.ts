import { buildScopedCacheKey, requireParam, requireUser } from './cache.utils';
import { Request } from 'express';
import { AuthedRequest } from '../types';

describe('cache.utils', () => {
  describe('requireParam', () => {
    it('returns param value when present and non-empty', () => {
      const req = { params: { id: '123' } } as unknown as Request;
      expect(requireParam(req, 'id')).toBe('123');
    });

    it('throws error when param is missing', () => {
      const req = { params: {} } as unknown as Request;
      expect(() => requireParam(req, 'id')).toThrow(
        'Expected route param "id" to be a non-empty string',
      );
    });

    it('throws error when param is empty string', () => {
      const req = { params: { id: '' } } as unknown as Request;
      expect(() => requireParam(req, 'id')).toThrow(
        'Expected route param "id" to be a non-empty string',
      );
    });
  });

  describe('requireUser', () => {
    it('returns authenticated user when user.sub exists', () => {
      const user = { sub: 'u-1', email: 'a@b.com' };
      const req = { user } as unknown as Request;
      expect(requireUser(req)).toBe(user);
    });

    it('throws error when req.user is undefined', () => {
      const req = {} as unknown as Request;
      expect(() => requireUser(req)).toThrow('Expected authenticated user on request');
    });

    it('throws error when req.user.sub is missing', () => {
      const req = { user: {} } as unknown as Request;
      expect(() => requireUser(req)).toThrow('Expected authenticated user on request');
    });
  });

  describe('buildScopedCacheKey', () => {
    it('returns null when user.sub is missing', () => {
      const req = {
        method: 'GET',
        originalUrl: '/api/v1/projects',
        params: {},
      } as unknown as AuthedRequest;

      expect(buildScopedCacheKey(req)).toBeNull();
    });

    it('partitions by user and orgId from JWT when route param is absent', () => {
      const reqA = {
        method: 'GET',
        originalUrl: '/api/v1/billing/subscription',
        params: {},
        user: { sub: 'u-1', orgId: 'org-a' },
      } as unknown as AuthedRequest;
      const reqB = {
        method: 'GET',
        originalUrl: '/api/v1/billing/subscription',
        params: {},
        user: { sub: 'u-1', orgId: 'org-b' },
      } as unknown as AuthedRequest;

      expect(buildScopedCacheKey(reqA)).toBe('cache:u-1:org-a:GET:/api/v1/billing/subscription');
      expect(buildScopedCacheKey(reqB)).toBe('cache:u-1:org-b:GET:/api/v1/billing/subscription');
      expect(buildScopedCacheKey(reqA)).not.toBe(buildScopedCacheKey(reqB));
    });

    it('prefers route orgId param over JWT orgId', () => {
      const req = {
        method: 'GET',
        originalUrl: '/api/v1/organizations/org-param/teams',
        params: { orgId: 'org-param' },
        user: { sub: 'u-1', orgId: 'org-jwt' },
      } as unknown as AuthedRequest;

      expect(buildScopedCacheKey(req)).toBe(
        'cache:u-1:org-param:GET:/api/v1/organizations/org-param/teams',
      );
    });
  });
});
