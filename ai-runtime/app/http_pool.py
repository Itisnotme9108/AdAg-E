from __future__ import annotations

import asyncio
import httpx

_CLIENTS: dict[int, httpx.AsyncClient] = {}


def get_http_client() -> httpx.AsyncClient:
    """Return a warm keep-alive httpx.AsyncClient scoped to the active event loop."""
    loop = asyncio.get_running_loop()
    key = id(loop)
    client = _CLIENTS.get(key)
    if client is None or client.is_closed:
        client = httpx.AsyncClient(
            timeout=httpx.Timeout(20.0, connect=3.0),
            limits=httpx.Limits(
                max_connections=32,
                max_keepalive_connections=16,
                keepalive_expiry=60.0,
            ),
        )
        _CLIENTS[key] = client
    return client


async def close_http_clients() -> None:
    for key in list(_CLIENTS.keys()):
        client = _CLIENTS.pop(key, None)
        if client is not None and not client.is_closed:
            try:
                await client.aclose()
            except Exception:
                pass
