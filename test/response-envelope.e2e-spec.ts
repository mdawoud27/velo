import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createTestApp } from './support/test-app';

describe('Response envelope (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('POST /api/v1/auth/forgot-password', () => {
    it('keeps the ServiceMessage message at the top level with data: null', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/forgot-password')
        .send({ email: 'nobody@example.com' })
        .expect(200);

      expect(Object.keys(res.body).sort()).toEqual(['data', 'message', 'success', 'timestamp']);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toBeNull();
      expect(res.body.message).toBe('If that account exists, a reset link has been sent');
      expect(typeof res.body.timestamp).toBe('string');
    });
  });
});
