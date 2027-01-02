import { ConfigModule } from '@nestjs/config';
import { validateConfig } from './config.validation';

function validConfig(): Record<string, string> {
  return {
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/velo',
    REDIS_URL: 'redis://localhost:6379',
    // SESSION_SECRET: 'session-secret',
    JWT_ACCESS_SECRET: 'access-secret',
    JWT_ACCESS_EXPIRES_IN: '15m',
    JWT_REFRESH_SECRET: 'refresh-secret',
    JWT_REFRESH_EXPIRES_IN: '7d',
    JWT_2FA_CHALLENGE_SECRET: 'challenge-secret',
    JWT_2FA_CHALLENGE_EXPIRES_IN: '5m',
    FRONTEND_URL: 'https://app.example.com',
    STRIPE_SECRET_KEY: 'sk_test_secret',
    STRIPE_WEBHOOK_SECRET: 'whsec_secret',
    STRIPE_PRO_PRICE_ID: 'price_pro',
    STRIPE_BUSINESS_PRICE_ID: 'price_business',
    GROQ_API_KEY: 'groq-secret',
    SMTP_HOST: 'smtp.example.com',
    SMTP_USER: 'smtp-user',
    SMTP_PASS: 'smtp-secret',
  };
}

describe('validateConfig', () => {
  it('accepts required settings without optional OAuth credentials', () => {
    const config = validConfig();

    expect(validateConfig(config)).toBe(config);
    expect(config.GOOGLE_CLIENT_ID).toBeUndefined();
    expect(config.GITHUB_CLIENT_ID_DEV).toBeUndefined();
  });

  it('reports missing and malformed setting names without exposing values', () => {
    const config = {
      ...validConfig(),
      DATABASE_URL: 'private-database-value',
      JWT_ACCESS_EXPIRES_IN: 'private-duration-value',
      PORT: 'private-port-value',
    };

    delete config.GROQ_API_KEY;

    expect(() => validateConfig(config)).toThrow(/GROQ_API_KEY is required/);
    try {
      validateConfig(config);
    } catch (error) {
      expect((error as Error).message).not.toContain('private-database-value');
      expect((error as Error).message).not.toContain('private-duration-value');
      expect((error as Error).message).not.toContain('private-port-value');
    }
  });

  it('rejects invalid URLs, durations, and ports', () => {
    const config = {
      ...validConfig(),
      DATABASE_URL: 'https://db.example.com',
      REDIS_URL: 'http://redis.example.com',
      JWT_REFRESH_EXPIRES_IN: 'one week',
      PORT: '70000',
    };

    expect(() => validateConfig(config)).toThrow(/DATABASE_URL must use a supported URL protocol/);
    expect(() => validateConfig(config)).toThrow(/REDIS_URL must use a supported URL protocol/);
    expect(() => validateConfig(config)).toThrow(/JWT_REFRESH_EXPIRES_IN must be a duration/);
    expect(() => validateConfig(config)).toThrow(/PORT must be an integer/);
  });

  it('fails ConfigModule initialization before the app can become ready', async () => {
    const previousKey = process.env.JWT_2FA_CHALLENGE_SECRET;
    delete process.env.JWT_2FA_CHALLENGE_SECRET;

    try {
      await expect(
        ConfigModule.forRoot({ ignoreEnvFile: true, validate: validateConfig }),
      ).rejects.toThrow(/JWT_2FA_CHALLENGE_SECRET is required/);
    } finally {
      if (previousKey === undefined) delete process.env.JWT_2FA_CHALLENGE_SECRET;
      else process.env.JWT_2FA_CHALLENGE_SECRET = previousKey;
    }
  });
});
