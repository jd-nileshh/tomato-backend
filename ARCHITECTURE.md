# Architecture

One deployable Node.js service with clear modules, backed by Postgres and Redis.

## Big picture
    Customer / Restaurant / Rider apps
              │ HTTP (JWT)                    ▲ SSE (live tracking)
              ▼                               │
    ┌────────────────────┐   publish   ┌──────┴───────┐
    │ API (Fastify)      │────────────>│ Redis        │  rider GEO index, last-seen,
    │ orders, auth,      │<────────────│ pub/sub      │  pub/sub, rate-limit counters
    │ payments, support  │  GEO/pings  └──────▲───────┘
    └─────────┬──────────┘                    │ nearest riders
              │ SQL                           │
              ▼                        ┌──────┴───────┐
    ┌────────────────────┐  claims jobs│ Dispatch     │
    │ Postgres           │<────────────│ worker       │
    │ users, orders,     │  (SKIP      │ (async loop) │
    │ offers, job queue  │   LOCKED)   └──────────────┘
    └────────────────────┘

## Modules (`src/`)
| Module | Responsibility |
|---|---|
| `routes.js` | HTTP endpoints, validation schemas, OpenAPI |
| `auth.js` | JWT, roles, password hashing, per-user rate limit |
| `orders.js` | State machine, idempotent creation, cancellation |
| `dispatch.js` | Queue worker, offers, accept/reject, batching, surge |
| `locations.js` | Rider pings, nearest-rider search, offline sweep (Redis GEO) |
| `tracking.js`, `eta.js` | SSE stream and ETA calculation |
| `payments.js` | Signed webhook, replay-safe payment handling |
| `support.js` | Support answers from real order data, delay classification |
| `geo.js` | Distance and route planning |
| `db.js`, `bus.js` | Postgres schema/transactions, Redis connections |

## Key decisions
1. **The queue lives in Postgres.** A job is created in the same transaction that marks an order READY, so it can't be lost. Workers claim jobs with `FOR UPDATE SKIP LOCKED`, so several workers can run safely. Dispatch never runs inside an HTTP request.
2. **The database prevents double assignment.** The order row is locked on offer and accept, and a unique index allows only one live offer per order.
3. **A rider's slot is reserved when the offer is made** (`load+1 WHERE load<capacity`), so accepting can never exceed capacity. Expiry, rejection and cancellation release it.
4. **Late accepts are refused** using the database clock inside the locked transaction (`409 OFFER_EXPIRED`).
5. **Locations never touch SQL.** A ping is one Redis pipeline: GEOADD, ZADD and PUBLISH. Riders silent for 60 s are ignored at once and removed by a sweeper.
6. **Tracking subscribes to Redis channels**, one for the order and one for its rider. A location ping reaches customers without any database lookup.
7. **Payments:** HMAC signature check on the raw body, 5-minute window, event ids stored for idempotency. An order can't be ACCEPTED until paid.
8. **Support is grounded:** the model can only call tools scoped to the caller's own orders, and answers that contradict the real status are discarded for a rules-based answer.

## Order flow
    PLACED ──(payment webhook)──> PAID ──> ACCEPTED ──> READY ──(job queued)──> offer to nearest rider
       │                                                                          │ accept within 30 s
       └── cancel rules ──> CANCELLED                       PICKED_UP <───────────┘  (else next rider)
                                                                 │
                                                             DELIVERED

## Scaling path
- API servers are stateless: add replicas.
- Run `ROLE=api` and `ROLE=worker` separately; workers scale safely.
- Split the Redis GEO key by city or zone for more write throughput.
- Move dispatch polling to Redis Streams or a message broker only if Postgres polling becomes the bottleneck.

## Known limits
Prices come from the client (no menu service), ETA uses straight-line distance, Redis pub/sub is best effort (reconnecting clients get a fresh snapshot), and the free hosting tier is slower than a real deployment.