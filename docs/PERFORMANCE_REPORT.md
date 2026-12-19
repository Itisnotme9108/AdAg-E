# YourVideo — Control Plane Performance Baseline

Date: 2026-12-19
Script: [`tests/load/control_plane_bench.py`](../tests/load/control_plane_bench.py)

## Scope & Methodology
- **Hardware / Runtime:** Local Windows workstation, Python `3.15.2`, single-worker `uvicorn`, portable PostgreSQL `16.6` (`pool_size=10`, `max_overflow=20`), portable Redis `8.12.1`.
- **Media Provider:** `mock` (zero billable load sent to LiveKit Cloud).
- **Important distinction:** These numbers measure **Control Plane HTTP/DB/Redis latency and concurrency only**. They do **not** represent LiveKit Cloud SFU media capacity, WebRTC bitrate, or video participant limits.

## Measured Results
| Operation | Concurrency / Total | Errors | Throughput (RPS) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `GET /health` | `c=10, n=40` | `0` | `369.65` | `24.12` | `33.25` | `34.48` | `34.48` |
| `GET /ready` (PG + Redis + mock) | `c=5, n=20` | `0` | `130.12` | `20.51` | `104.66` | `119.09` | `119.09` |
| `POST /v1/rooms` | `c=5, n=10` | `0` | `65.96` | `69.70` | `82.87` | `82.87` | `82.87` |
| `POST /v1/rooms/{id}/join` (single room) | `c=8, n=24` | `0` | `38.56` | `186.39` | `255.53` | `287.98` | `287.98` |
| `REDIS PING` (direct) | `c=1, n=50` | `0` | — | `0.32` | `0.45` | — | `30.52` |

## Bottlenecks & Scaling Notes
1. **Single-room `join` row-lock serialization:** `POST /v1/rooms/{id}/join` executes `SELECT ... FOR UPDATE` on the room row to strictly enforce `max_participants` under concurrency (verified `2×200`, `4×409` on PG 16.6). Under 8 concurrent joins to the *same* room, latency rises to `p50=186 ms` (`p95=256 ms`). This is expected and acceptable for typical rooms; for thundering-herd webinar launches (>100 joins/sec to one room), introduce Redis atomic slot reservation before DB commit.
2. **Real LiveKit Cloud RTT:** When `MEDIA_PROVIDER=livekit`, `create_room` and `join` add an external LiveKit Cloud HTTPS Twirp round-trip (observed `~418 ms` from this workstation on initial probe). Pre-creating rooms and keeping token minting local (or skipping redundant `create_or_ensure_room` when `provider_room_sid` is cached) will cut join latency significantly.
3. **Single `uvicorn` worker:** Local benchmark used 1 worker; staging/production should run `2–4` workers per container (`--workers` or multi-container replicas) behind TLS load balancing.
