import { randomUUID, sign, verify } from 'node:crypto';

const ISSUER = 'loxi-architect-v1';

function jsonPart(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function authError(message, statusCode = 401) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export function signAccessToken(privateKey, { subject, audience, role, pool = 'public', ttlSeconds = 3600 }) {
  const now = Math.floor(Date.now() / 1000);
  const header = jsonPart({ alg: 'RS256', typ: 'JWT' });
  const claims = jsonPart({
    sub: subject,
    aud: audience,
    role,
    pool,
    iat: now,
    exp: now + ttlSeconds,
    iss: ISSUER,
    jti: randomUUID(),
  });
  const input = `${header}.${claims}`;
  const signature = sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
  return `${input}.${signature}`;
}

export function verifyAccessToken(token, publicKey, { audience, role } = {}) {
  if (typeof token !== 'string') throw authError('Missing access token');
  const parts = token.split('.');
  if (parts.length !== 3) throw authError('Invalid access token');
  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  } catch {
    throw authError('Invalid access token');
  }
  const validSignature = header.alg === 'RS256'
    && verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], 'base64url'));
  const now = Date.now() / 1000;
  if (!validSignature || claims.iss !== ISSUER || claims.aud !== audience
      || claims.role !== role || claims.pool !== 'public' || typeof claims.sub !== 'string'
      || !claims.sub || !Number.isFinite(claims.exp) || claims.exp <= now) {
    throw authError('Invalid or expired access token');
  }
  return claims;
}

export class PublicRateLimiter {
  constructor({ sessionTasksPerHour = 10, ipTasksPerDay = 30, concurrentPerSession = 2, enrollmentsPerHour = 10 } = {}) {
    Object.assign(this, { sessionTasksPerHour, ipTasksPerDay, concurrentPerSession, enrollmentsPerHour });
    this.sessionTasks = new Map();
    this.ipTasks = new Map();
    this.active = new Map();
    this.enrollments = new Map();
  }

  prune(map, key, cutoff) {
    const recent = (map.get(key) || []).filter(timestamp => timestamp > cutoff);
    if (recent.length) map.set(key, recent);
    else map.delete(key);
    return recent;
  }

  issue(ip) {
    const now = Date.now();
    const attempts = this.prune(this.enrollments, ip, now - 3_600_000);
    if (attempts.length >= this.enrollmentsPerHour) throw authError('Too many enrollment attempts; try again later', 429);
    attempts.push(now);
    this.enrollments.set(ip, attempts);
  }

  consume(sessionId, ip) {
    const now = Date.now();
    const sessionTasks = this.prune(this.sessionTasks, sessionId, now - 3_600_000);
    const ipTasks = this.prune(this.ipTasks, ip, now - 86_400_000);
    const active = this.active.get(sessionId) || 0;
    if (sessionTasks.length >= this.sessionTasksPerHour) throw authError('Public session limit reached; try again later', 429);
    if (ipTasks.length >= this.ipTasksPerDay) throw authError('Daily public task limit reached; try again tomorrow', 429);
    if (active >= this.concurrentPerSession) throw authError('Too many concurrent public tasks', 429);
    sessionTasks.push(now);
    ipTasks.push(now);
    this.sessionTasks.set(sessionId, sessionTasks);
    this.ipTasks.set(ip, ipTasks);
    this.active.set(sessionId, active + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = Math.max(0, (this.active.get(sessionId) || 1) - 1);
      if (remaining) this.active.set(sessionId, remaining);
      else this.active.delete(sessionId);
    };
  }
}

export function bearerToken(header) {
  const match = /^Bearer\s+(.+)$/i.exec(header || '');
  if (!match) throw authError('Bearer token required');
  return match[1];
}
