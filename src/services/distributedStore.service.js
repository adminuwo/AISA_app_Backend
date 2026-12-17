import { env } from '../config/env.js';

const memoryCounters = new Map();
const inFlightSlots = new Map();
const MAX_MEMORY_COUNTERS = 10_000;
const MAX_INFLIGHT_KEYS = 5_000;

export function isDistributedRedisEnabled() {
  return Boolean(env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN);
}

async function runUpstashPipeline(commands) {
  const url = `${env.UPSTASH_REDIS_REST_URL}/pipeline`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.UPSTASH_REDIS_REST_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(1500),
  });
  if (!res.ok) throw new Error(`Upstash HTTP ${res.status}`);
  return res.json();
}

function memoryIncrement(key, windowMs) {
  const now = Date.now();
  const prev = memoryCounters.get(key);
  if (!prev || now >= prev.resetAt) {
    const entry = { count: 1, resetAt: now + windowMs };
    memoryCounters.set(key, entry);
    if (memoryCounters.size > MAX_MEMORY_COUNTERS) {
      const oldest = memoryCounters.keys().next().value;
      if (oldest) memoryCounters.delete(oldest);
    }
    return { totalHits: 1, resetTime: new Date(entry.resetAt) };
  }
  prev.count += 1;
  return { totalHits: prev.count, resetTime: new Date(prev.resetAt) };
}

/**
 * express-rate-limit v8 compatible distributed store:
 * Uses Upstash Redis REST pipeline when UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN are set,
 * automatically falling back to bounded in-memory counters if Redis is unset or transiently unreachable.
 */
export function createDistributedRateLimitStore(defaultWindowMs = 60_000, prefix = 'aisa:rl:') {
  let windowMs = defaultWindowMs;
  return {
    localKeys: !isDistributedRedisEnabled(),
    init(options) {
      if (options?.windowMs) windowMs = options.windowMs;
    },
    async increment(key) {
      const fullKey = `${prefix}${key}`;
      if (isDistributedRedisEnabled()) {
        try {
          const results = await runUpstashPipeline([
            ['INCR', fullKey],
            ['PTTL', fullKey],
          ]);
          const totalHits = Number(results?.[0]?.result || 1);
          let pttl = Number(results?.[1]?.result ?? -1);
          if (totalHits === 1 || pttl < 0) {
            await runUpstashPipeline([['PEXPIRE', fullKey, String(windowMs)]]).catch(() => {});
            pttl = windowMs;
          }
          return { totalHits, resetTime: new Date(Date.now() + Math.max(1000, pttl)) };
        } catch {
          // Graceful fail-open to local memory bucket so Redis hiccups never take down the API
        }
      }
      return memoryIncrement(fullKey, windowMs);
    },
    async decrement(key) {
      const fullKey = `${prefix}${key}`;
      if (isDistributedRedisEnabled()) {
        await runUpstashPipeline([['DECR', fullKey]]).catch(() => {});
        return;
      }
      const prev = memoryCounters.get(fullKey);
      if (prev && prev.count > 0) prev.count -= 1;
    },
    async resetKey(key) {
      const fullKey = `${prefix}${key}`;
      if (isDistributedRedisEnabled()) {
        await runUpstashPipeline([['DEL', fullKey]]).catch(() => {});
        return;
      }
      memoryCounters.delete(fullKey);
    },
  };
}

/**
 * Per-actor concurrency guard for expensive AI/voice operations (prevents parallel burst OOM & quota races).
 */
export function acquireAiSlot(actorKey, maxConcurrent = 3) {
  const k = String(actorKey || 'anon');
  const current = inFlightSlots.get(k) || 0;
  if (current >= maxConcurrent) return false;
  inFlightSlots.set(k, current + 1);
  if (inFlightSlots.size > MAX_INFLIGHT_KEYS) {
    const oldest = inFlightSlots.keys().next().value;
    if (oldest && oldest !== k) inFlightSlots.delete(oldest);
  }
  return true;
}

export function releaseAiSlot(actorKey) {
  const k = String(actorKey || 'anon');
  const current = inFlightSlots.get(k) || 0;
  if (current <= 1) inFlightSlots.delete(k);
  else inFlightSlots.set(k, current - 1);
}
