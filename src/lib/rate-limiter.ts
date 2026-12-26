import { NextRequest } from 'next/server';

interface RateLimitRecord {
  timestamps: number[];
  windowMs: number;
}

// In-memory sliding window rate limiter
const globalStore = globalThis as unknown as { __imiRateLimitStore?: Map<string, RateLimitRecord> };
const store = globalStore.__imiRateLimitStore || (globalStore.__imiRateLimitStore = new Map<string, RateLimitRecord>());

// Periodic cleanup of stale entries every 10 minutes
const cleanupFlag = globalThis as unknown as { __imiRateLimitCleanupStarted?: boolean };
if (!cleanupFlag.__imiRateLimitCleanupStarted) {
  cleanupFlag.__imiRateLimitCleanupStarted = true;
  setInterval(() => {
    const now = Date.now();
    for (const [key, record] of store.entries()) {
      const retention = Math.max(60 * 1000, record.windowMs || 60 * 1000);
      record.timestamps = record.timestamps.filter((ts) => now - ts < retention);
      if (record.timestamps.length === 0) {
        store.delete(key);
      }
    }
  }, 10 * 60 * 1000);
}

export interface RateLimitOptions {
  windowMs: number; // e.g. 60000ms (1 minute)
  maxRequests: number; // e.g. 5 requests
  actionName: string; // e.g. 'admin_login', 'upload', 'join'
}

export function getClientIp(req: NextRequest): string {
  return (
    req.headers.get('x-forwarded-for')?.split(',')[0].trim() ||
    req.headers.get('x-real-ip') ||
    '127.0.0.1'
  );
}

export function resetRateLimit(actionName?: string): void {
  if (actionName) {
    for (const key of store.keys()) {
      if (key.startsWith(`${actionName}:`)) {
        store.delete(key);
      }
    }
  } else {
    store.clear();
  }
}

export function checkKeyRateLimit(
  identifier: string,
  options: RateLimitOptions
): { allowed: boolean; remaining: number; resetInSeconds: number } {
  const key = `${options.actionName}:${identifier}`;
  const now = Date.now();
  const windowStart = now - options.windowMs;

  let record = store.get(key);
  if (!record) {
    record = { timestamps: [], windowMs: options.windowMs };
    store.set(key, record);
  } else {
    record.windowMs = Math.max(record.windowMs, options.windowMs);
  }

  // Filter timestamps within current window
  record.timestamps = record.timestamps.filter((ts) => ts > windowStart);

  if (record.timestamps.length >= options.maxRequests) {
    const oldestTimestamp = record.timestamps[0];
    const resetInSeconds = Math.max(1, Math.ceil((oldestTimestamp + options.windowMs - now) / 1000));
    return {
      allowed: false,
      remaining: 0,
      resetInSeconds,
    };
  }

  record.timestamps.push(now);
  return {
    allowed: true,
    remaining: options.maxRequests - record.timestamps.length,
    resetInSeconds: Math.ceil(options.windowMs / 1000),
  };
}

export function getKeyCooldownRemaining(identifier: string, actionName: string, windowMs: number): number {
  const key = `${actionName}:${identifier}`;
  const record = store.get(key);
  if (!record || record.timestamps.length === 0) return 0;
  const now = Date.now();
  const latest = record.timestamps[record.timestamps.length - 1];
  const remainingMs = latest + windowMs - now;
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

export function checkRateLimit(
  req: NextRequest,
  options: RateLimitOptions
): { allowed: boolean; remaining: number; resetInSeconds: number } {
  return checkKeyRateLimit(getClientIp(req), options);
}
