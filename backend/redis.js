const Redis = require('ioredis');
const fs = require('fs');
const discordNotifier = require('./services/discordNotifier');

let lastRedisErrorTime = 0;
const inDocker = fs.existsSync('/.dockerenv');
const defaultRedisUrl = inDocker ? 'redis://redis:6379' : 'redis://127.0.0.1:6379';
let redisUrl = process.env.REDIS_URL || defaultRedisUrl;

// When running outside Docker (e.g. native Windows/Linux dev), Docker hostname 'redis' will not resolve
if (!inDocker && /^redis:\/\/redis(?=[:/]|$)/i.test(redisUrl)) {
  redisUrl = redisUrl.replace(/^redis:\/\/redis/i, 'redis://127.0.0.1');
}

const redis = new Redis(redisUrl, {
  maxRetriesPerRequest: 1,
  enableReadyCheck: true,
  lazyConnect: false,
  retryStrategy(times) {
    // Retry periodically without blocking node event loop
    return Math.min(times * 2000, 30000);
  }
});

redis.on('error', (err) => {
  const now = Date.now();
  if (now - lastRedisErrorTime > 60000) {
    console.warn(`[Redis Notice] Redis is not reachable at ${redisUrl} (${err.message}). Native sequential transcode manager is actively running.`);
    lastRedisErrorTime = now;
    discordNotifier.notifyAlert(
      'Redis Unreachable',
      `Falling back to native sequential transcode manager.\nError: \`${err.message}\``,
      { level: 'warn', dedupeKey: 'redis_down', cooldownMs: 10 * 60 * 1000 }
    );
  }
});

module.exports = redis;
