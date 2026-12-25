/** Cache primitives: managers (memory/redis) + read-through memoization. */

export {
  type CacheHit,
  type CacheManager,
  MemoryCacheManager,
  type RedisLike,
  RedisCacheManager,
} from "@/cache/manager";
export { type CachedOptions, cached } from "@/cache/cached";
