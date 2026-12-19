from __future__ import annotations

from redis import ConnectionPool, Redis

from app.config import get_settings

_redis_pool: ConnectionPool | None = None
_redis_client: Redis | None = None


def get_redis() -> Redis:
    global _redis_pool, _redis_client
    if _redis_client is None:
        settings = get_settings()
        timeout = max(0.5, float(settings.redis_socket_timeout_seconds))
        _redis_pool = ConnectionPool.from_url(
            settings.redis_url,
            decode_responses=True,
            max_connections=settings.redis_max_connections,
            socket_connect_timeout=timeout,
            socket_timeout=timeout,
            retry_on_timeout=True,
            health_check_interval=30,
        )
        _redis_client = Redis(connection_pool=_redis_pool)
    return _redis_client


def close_redis() -> None:
    global _redis_pool, _redis_client
    if _redis_client is not None:
        _redis_client.close()
        _redis_client = None
    if _redis_pool is not None:
        _redis_pool.disconnect()
        _redis_pool = None
