import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { PublicRateLimiter, signAccessToken, verifyAccessToken } from '../src/public-auth.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

test('public access token binds subject, audience, role and pool', () => {
  const token = signAccessToken(privateKey, { subject: 'worker-1', audience: 'loxi-grid', role: 'worker' });
  const claims = verifyAccessToken(token, publicKey, { audience: 'loxi-grid', role: 'worker' });
  assert.equal(claims.sub, 'worker-1');
  assert.equal(claims.pool, 'public');
  assert.throws(() => verifyAccessToken(token, publicKey, { audience: 'loxi-public-api', role: 'worker' }));
  assert.throws(() => verifyAccessToken(token, publicKey, { audience: 'loxi-grid', role: 'client' }));
});

test('public limiter bounds frequency and concurrency and releases slots', () => {
  const limiter = new PublicRateLimiter({ sessionTasksPerHour: 2, ipTasksPerDay: 3, concurrentPerSession: 1, enrollmentsPerHour: 1 });
  limiter.issue('ip-a');
  assert.throws(() => limiter.issue('ip-a'), /enrollment/i);
  const release = limiter.consume('session-a', 'ip-a');
  assert.throws(() => limiter.consume('session-a', 'ip-a'), /concurrent/i);
  release();
  limiter.consume('session-a', 'ip-a')();
  assert.throws(() => limiter.consume('session-a', 'ip-a'), /session limit/i);
  limiter.consume('session-b', 'ip-a')();
  assert.throws(() => limiter.consume('session-c', 'ip-a'), /daily/i);
});
