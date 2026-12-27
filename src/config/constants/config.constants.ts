export const REQUIRED_CONFIG_KEYS = [
  'DATABASE_URL',
  'REDIS_URL',
  'SESSION_SECRET',
  'JWT_ACCESS_SECRET',
  'JWT_ACCESS_EXPIRES_IN',
  'JWT_REFRESH_SECRET',
  'JWT_REFRESH_EXPIRES_IN',
  'JWT_2FA_CHALLENGE_SECRET',
  'JWT_2FA_CHALLENGE_EXPIRES_IN',
  'FRONTEND_URL',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_PRO_PRICE_ID',
  'STRIPE_BUSINESS_PRICE_ID',
  'GROQ_API_KEY',
  'SMTP_HOST',
  'SMTP_USER',
  'SMTP_PASS',
] as const;

export const CONFIG_URL_PROTOCOLS = {
  DATABASE_URL: ['postgres:', 'postgresql:'],
  REDIS_URL: ['redis:', 'rediss:'],
  FRONTEND_URL: ['http:', 'https:'],
} as const;

export const CONFIG_DURATION_PATTERN = /^(?:\d+|\d+[smhdw])$/;
export const CONFIG_PORT_PATTERN = /^\d+$/;
