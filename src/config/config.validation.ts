import {
  CONFIG_DURATION_PATTERN,
  CONFIG_PORT_PATTERN,
  CONFIG_URL_PROTOCOLS,
  REQUIRED_CONFIG_KEYS,
} from './constants';

export function validateConfig(config: Record<string, unknown>): Record<string, unknown> {
  const errors: string[] = [];

  for (const key of REQUIRED_CONFIG_KEYS) {
    const value = config[key];
    if (typeof value !== 'string' || value.trim() === '') {
      errors.push(`${key} is required`);
    }
  }

  for (const [key, protocols] of Object.entries(CONFIG_URL_PROTOCOLS)) {
    const value = config[key];
    if (typeof value !== 'string' || value.trim() === '') continue;

    try {
      const url = new URL(value);
      if (!(protocols as readonly string[]).includes(url.protocol)) {
        errors.push(`${key} must use a supported URL protocol`);
      }
    } catch {
      errors.push(`${key} must be a valid URL`);
    }
  }

  for (const key of [
    'JWT_ACCESS_EXPIRES_IN',
    'JWT_REFRESH_EXPIRES_IN',
    'JWT_2FA_CHALLENGE_EXPIRES_IN',
  ]) {
    const value = config[key];
    if (typeof value === 'string' && !CONFIG_DURATION_PATTERN.test(value.trim())) {
      errors.push(`${key} must be a duration in seconds or use s, m, h, d, or w`);
    }
  }

  if (config.PORT !== undefined) {
    const port = config.PORT;
    const portNumber = typeof port === 'string' ? Number(port) : Number.NaN;
    if (
      typeof port !== 'string' ||
      !CONFIG_PORT_PATTERN.test(port) ||
      portNumber < 1 ||
      portNumber > 65535
    ) {
      errors.push('PORT must be an integer between 1 and 65535');
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid environment configuration: ${errors.join('; ')}`);
  }

  return config;
}
