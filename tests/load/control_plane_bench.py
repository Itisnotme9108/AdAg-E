"""Conservative local Control Plane performance & latency benchmark (MEDIA_PROVIDER=mock).

Measures Control Plane API throughput/latency against local PostgreSQL 16 + Redis 8.
Does NOT send load to LiveKit Cloud or infer WebRTC video media capacity.
"""
from __future__ import annotations

import json
import os
import statistics
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

import httpx

BASE_URL = os.environ.get("CONTROL_API_URL", "http://127.0.0.1:8000").rstrip("/")


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((p / 100.0) * (len(ordered) - 1)))))
    return round(ordered[idx], 2)


def summarize(name: str, latencies_ms: list[float], errors: int, wall_s: float) -> dict:
    return {
        "operation": name,
        "requests": len(latencies_ms) + errors,
        "errors": errors,
        "rps": round((len(latencies_ms) + errors) / max(wall_s, 0.001), 2),
        "p50_ms": percentile(latencies_ms, 50),
        "p95_ms": percentile(latencies_ms, 95),
        "p99_ms": percentile(latencies_ms, 99),
        "max_ms": round(max(latencies_ms), 2) if latencies_ms else 0.0,
    }


def main() -> None:
    limits = httpx.Limits(max_connections=30, max_keepalive_connections=20)
    with httpx.Client(base_url=BASE_URL, timeout=15.0, limits=limits) as client:
        # Setup single benchmark tenant
        tag = uuid.uuid4().hex[:8]
        reg = client.post(
            "/v1/auth/register",
            json={
                "email": f"bench_{tag}@yourvideo.test",
                "name": "Bench Runner",
                "password": "StrongPassword123!",
            },
        )
        reg.raise_for_status()
        jwt_tok = reg.json()["access_token"]
        proj = client.post(
            "/v1/projects", headers={"Authorization": f"Bearer {jwt_tok}"}, json={"name": f"Bench {tag}"}
        )
        proj.raise_for_status()
        key = client.post(
            f"/v1/projects/{proj.json()['id']}/api-keys",
            headers={"Authorization": f"Bearer {jwt_tok}"},
            json={"name": "bench-key"},
        )
        key.raise_for_status()
        headers = {"X-API-Key": key.json()["api_key"]}

        # Increase rate limit note: conservative counts stay under default 120 rpm api / 60 rpm auth
        results = []

        # 1. GET /health (20 sequential + 40 concurrent @ 10 workers)
        lats, errs = [], 0
        t0 = time.perf_counter()
        def _hit_health(_i):
            ts = time.perf_counter()
            r = client.get("/health")
            return r.status_code, (time.perf_counter() - ts) * 1000
        with ThreadPoolExecutor(max_workers=10) as pool:
            for code, ms in pool.map(_hit_health, range(40)):
                if code == 200:
                    lats.append(ms)
                else:
                    errs += 1
        results.append(summarize("GET /health (c=10, n=40)", lats, errs, time.perf_counter() - t0))

        # 2. GET /ready (PG + Redis + mock provider, c=5, n=20)
        lats, errs = [], 0
        t0 = time.perf_counter()
        def _hit_ready(_i):
            ts = time.perf_counter()
            r = client.get("/ready")
            return r.status_code, (time.perf_counter() - ts) * 1000
        with ThreadPoolExecutor(max_workers=5) as pool:
            for code, ms in pool.map(_hit_ready, range(20)):
                if code == 200:
                    lats.append(ms)
                else:
                    errs += 1
        results.append(summarize("GET /ready (c=5, n=20)", lats, errs, time.perf_counter() - t0))

        # 3. POST /v1/rooms concurrent creation (c=5, n=10)
        room_ids: list[str] = []
        lats, errs = [], 0
        t0 = time.perf_counter()
        def _create_room(i):
            ts = time.perf_counter()
            r = client.post(
                "/v1/rooms",
                headers=headers,
                json={"external_name": f"bench_r_{i}_{tag}", "max_participants": 25},
            )
            return r.status_code, (time.perf_counter() - ts) * 1000, (r.json().get("id") if r.status_code == 201 else None)
        with ThreadPoolExecutor(max_workers=5) as pool:
            for code, ms, rid in pool.map(_create_room, range(10)):
                if code == 201 and rid:
                    lats.append(ms)
                    room_ids.append(rid)
                else:
                    errs += 1
        results.append(summarize("POST /v1/rooms (c=5, n=10)", lats, errs, time.perf_counter() - t0))

        # 4. POST /v1/rooms/{id}/join concurrent token minting (c=8, n=24 across single room)
        target_room = room_ids[0]
        lats, errs = [], 0
        t0 = time.perf_counter()
        def _join(i):
            ts = time.perf_counter()
            r = client.post(
                f"/v1/rooms/{target_room}/join",
                headers=headers,
                json={"participant_id": f"bp_{i}", "display_name": f"Peer {i}"},
            )
            return r.status_code, (time.perf_counter() - ts) * 1000
        with ThreadPoolExecutor(max_workers=8) as pool:
            for code, ms in pool.map(_join, range(24)):
                if code == 200:
                    lats.append(ms)
                else:
                    errs += 1
        results.append(summarize("POST /v1/rooms/{id}/join (c=8, n=24)", lats, errs, time.perf_counter() - t0))

        # 5. Cleanup created benchmark rooms
        for rid in room_ids:
            client.post(f"/v1/rooms/{rid}/close", headers=headers)

        print(json.dumps({"base_url": BASE_URL, "media_provider": "mock", "results": results}, indent=2))


if __name__ == "__main__":
    main()
