import { describe, expect, it } from 'vitest';
import { ConfigError, describeEnv, loadEnv } from '../../server/config/env';

describe('loadEnv', () => {
  it('applies safe defaults and selects embedded modes when no services are configured', () => {
    const env = loadEnv({});
    expect(env.dbMode).toBe('pglite');
    expect(env.queueMode).toBe('embedded');
    expect(env.TRUST_PROXY).toBe(0); // never trust X-Forwarded-For unless told to
    expect(env.ARCWISE_GUEST).toBe(false);
    expect(env.ARCWISE_MAX_FILES).toBe(20_000);
  });

  it('selects postgres + redis modes from connection strings', () => {
    const env = loadEnv({
      DATABASE_URL: 'postgresql://u:p@ep-x-pooler.neon.tech/db?sslmode=require',
      REDIS_URL: 'rediss://default:p@host:6380',
    });
    expect(env.dbMode).toBe('postgres');
    expect(env.queueMode).toBe('redis');
  });

  it('rejects Redis without a shared database (workers could not share an embedded DB)', () => {
    expect(() => loadEnv({ REDIS_URL: 'redis://localhost:6379' })).toThrow(/REDIS_URL requires DATABASE_URL/);
  });

  it('rejects malformed connection strings and numbers out of range', () => {
    expect(() => loadEnv({ DATABASE_URL: 'mysql://x' })).toThrow(ConfigError);
    expect(() => loadEnv({ PORT: '99999' })).toThrow(ConfigError);
    expect(() => loadEnv({ WORKER_CONCURRENCY: '0' })).toThrow(ConfigError);
  });

  it('requires a strong session secret and no guest mode in production', () => {
    expect(() => loadEnv({ NODE_ENV: 'production' })).toThrow(/ARCWISE_SESSION_SECRET/);
    expect(() => loadEnv({ NODE_ENV: 'production', ARCWISE_SESSION_SECRET: 'x'.repeat(32), ARCWISE_GUEST: '1' })).toThrow(/ARCWISE_GUEST/);
    expect(loadEnv({ NODE_ENV: 'production', ARCWISE_SESSION_SECRET: 'x'.repeat(32) }).isProd).toBe(true);
  });

  it('validates the encryption key format', () => {
    expect(() => loadEnv({ ARCWISE_ENCRYPTION_KEY: 'short' })).toThrow(/64 hex/);
    expect(loadEnv({ ARCWISE_ENCRYPTION_KEY: 'a'.repeat(64) }).ARCWISE_ENCRYPTION_KEY).toHaveLength(64);
  });

  it('describeEnv never contains secrets or credentials', () => {
    const env = loadEnv({
      DATABASE_URL: 'postgresql://user:hunter2@host/db',
      REDIS_URL: 'redis://:redispass@host:6379',
      ARCWISE_SESSION_SECRET: 's'.repeat(40),
      ANTHROPIC_API_KEY: 'anthropic-secret-value',
      GITHUB_CLIENT_SECRET: 'gh-secret-value',
    });
    const text = JSON.stringify(describeEnv(env));
    for (const secret of ['hunter2', 'redispass', 'anthropic-secret-value', 'gh-secret-value', 's'.repeat(40)])
      expect(text).not.toContain(secret);
  });
});
