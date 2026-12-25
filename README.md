# Tomato backend

Fastify API, PostgreSQL (orders, offers, queue) and Redis (rider GEO index, pub/sub, rate limits). One deployable.

## Run
    docker compose up --build      # http://localhost:3000, OpenAPI at /docs
    npm test                       # needs Postgres db tomato_test (it is wiped) and Redis db 1
    ORDERS=200 RIDERS=100 npm run simulate

Deploy: push to GitHub, then Render > New > Blueprint (`render.yaml`). Settings are listed in `.env.example`.

## Architecture
    API ── tx: status=READY + insert dispatch_jobs ──> Postgres <── dispatch worker (polls every 200 ms)
     │ pings                                                            │ GEOSEARCH
     └──────────> Redis: GEO + last-seen + PUBLISH <───────────────────┘
                              └──> SSE gateway ──> customer

| Module | Job |
|---|---|
| `orders.js` | state machine, idempotent creation |
| `dispatch.js` | queue worker, offers, accept/reject, batching, surge |
| `locations.js` | pings, nearest riders, offline sweep |
| `tracking.js`, `eta.js` | SSE and ETA |
| `payments.js` | signed webhook |
| `support.js` | grounded support and delay classification |

The queue is a Postgres table claimed with `FOR UPDATE SKIP LOCKED`. A job is enqueued in the same transaction that
marks the order READY, so it cannot be lost. `ROLE=api` and `ROLE=worker` run the two halves separately.

## API
Errors: `{"error":{"code","message","details?"}}`. Auth: `Authorization: Bearer <jwt>`.

- `POST /api/auth/register`, `POST /api/auth/login`
- `POST /api/orders` with `Idempotency-Key`: `{"restaurant_id", "items":[{"name","qty":1,"price":100}], "drop":{"lat","lng"}}`
  (`qty` defaults to 1, `price` to 100, `drop` to the customer's location; aliases like `restaurantId`, `quantity`, `delivery_location` are accepted)
- `POST /api/orders/:id/status`: `{"status":"ACCEPTED"}`
- `GET /api/orders`, `GET /api/orders/:id`, `GET /api/orders/:id/track`
- `POST /api/riders/:id/location`: `{"lat","lng"}`
- `GET /api/riders/:id/offers`, `POST .../offers/:offerId/accept` and `/reject`, `GET /api/riders/:id/route`
- `POST /api/payments/webhook`
- `POST /api/support/ask`: `{"question", "order_id?"}`
- `GET /api/admin/delays`, `GET /api/admin/surge`
- `POST /api/eval/actors` (only with `EVAL_HOOKS=true`; unauthenticated, so turn it off outside testing)

### Tracking (SSE)
    curl -N -H "Authorization: Bearer $TOKEN" $BASE/api/orders/$ID/track
Browsers can use `?access_token=`. Events: `snapshot`, `status`, `location`, `eta` (every 15 s).
The stream closes after DELIVERED or CANCELLED. Reconnecting gives a fresh snapshot.

## Rules
| From → to | Who (admin may do any) |
|---|---|
| PLACED → ACCEPTED | restaurant, only after payment |
| ACCEPTED → READY | restaurant |
| READY → PICKED_UP → DELIVERED | assigned rider |
| PLACED → CANCELLED | customer or restaurant |
| ACCEPTED → CANCELLED | restaurant |
| READY → CANCELLED | admin |

A cancelled paid order gets `payment_status=REFUND_DUE`.

Webhook: bad or stale (over 5 minutes) signatures get 401. A repeated event id gets `200 {"duplicate":true}` and changes nothing.

## Walkthrough notes
**Double assignment.** Offering and accepting both lock the order row first. A partial unique index allows only one
PENDING or ACCEPTED offer per order. A rider slot is reserved when the offer is made, using
`UPDATE ... SET load=load+1 WHERE load<capacity`, backed by a CHECK constraint. None of this depends on there being one process.

**Accept after timeout.** Expiry is compared with the database clock inside the locked transaction. A late accept gets
`409 OFFER_EXPIRED` even if the worker has not processed the expiry yet. The worker then releases the slot and offers the next rider.

**Location write scaling.** A ping does no SQL: GEOADD, ZADD and PUBLISH in one pipeline, plus JWT check and a rate-limit
counter. 10,000 riders every 5 s is 2,000 pings/s. API replicas are stateless. Beyond one Redis node, split the GEO keys by
city or zone. Riders silent for 60 s are filtered from queries at once and swept every 5 s.

**Batching and surge.** A rider already heading to a pickup within 500 m, with a drop within 2 km, gets a 1.5 km ranking
discount. `/route` orders the stops and ETA follows that route. Surge (waiting orders above half the online riders)
widens the radius 1.5× and doubles the discount.

**Support.** Tools are limited to the caller's own orders. With `ANTHROPIC_API_KEY`, a model answers through tool calls,
and replies with no order lookup or a contradicting status are discarded. Otherwise, or on any failure, a rules-based
answer uses the same tools. Delay codes are computed from timestamps.

## Limits
- No menu service: item prices come from the client. A real system must price on the server.
- ETA uses straight-line distance × 1.3 at 20 km/h, with no traffic data.
- Pub/sub is best effort; a reconnect restores state.
- The model output check is a keyword guard, not proof of correctness.

## Load test
Local run, 100 riders and 300 orders over 2 minutes: 300 delivered, 0 double assignments, peak 2 per rider,
READY-to-accept p50 0.7 s, p95 1.2 s (riders poll every second).
