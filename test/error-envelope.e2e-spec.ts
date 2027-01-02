import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AuthService } from 'src/auth/auth.service';
import { createTestApp } from './support/test-app';

describe('Error envelope (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  it('wraps a 404 from an unmatched route', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/definitely-not-a-route')
      .expect(404);

    expect(Object.keys(res.body).sort()).toEqual(['error', 'success', 'timestamp']);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(res.body.error.message).toBe('Cannot GET /api/v1/definitely-not-a-route');
    expect(typeof res.body.timestamp).toBe('string');
  });

  it('wraps a 401 from a protected route with no token', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/users/me').expect(401);

    expect(Object.keys(res.body).sort()).toEqual(['error', 'success', 'timestamp']);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
    expect(res.body.error.message).toBe('Unauthorized');
    expect(typeof res.body.timestamp).toBe('string');
  });

  it('keeps the status of a request error that is not an HttpException', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/forgot-password')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ email: 'nobody@example.com', pad: 'x'.repeat(300_000) }))
      .expect(413);

    expect(Object.keys(res.body).sort()).toEqual(['error', 'success', 'timestamp']);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(typeof res.body.timestamp).toBe('string');
  });

  it('wraps an error that is not an HttpException', async () => {
    jest
      .spyOn(app.get(AuthService), 'forgotPassword')
      .mockRejectedValueOnce(new Error('database exploded'));

    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'nobody@example.com' })
      .expect(500);

    expect(Object.keys(res.body).sort()).toEqual(['error', 'success', 'timestamp']);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('INTERNAL_SERVER_ERROR');
    expect(res.body.error.message).toBe('An error occurred');
    expect(typeof res.body.timestamp).toBe('string');
    expect(JSON.stringify(res.body)).not.toContain('database exploded');
  });
});
