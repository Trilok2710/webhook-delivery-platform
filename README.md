# Multi-Tenant Webhook Delivery Platform

A local learning project for tenant-scoped event intake and asynchronous webhook delivery. It uses Fastify, PostgreSQL, Redis/BullMQ, and Docker Compose.

## Run locally

1. Copy `.env.example` to `.env` and replace the development API key and signing secret.
2. Start the data services: `docker compose up -d`.
3. Install packages: `npm install`.
4. Create tables and the local tenant: `npm run db:migrate && npm run db:seed`.
5. Start the API and worker in separate terminals: `npm run dev:api` and `npm run dev:worker`.

Register a destination (replace the URL with a receiver you control):

```sh
curl -X POST http://localhost:3000/v1/endpoints \
  -H 'content-type: application/json' \
  -H 'x-api-key: wh_dev_replace_me' \
  -d '{"url":"http://localhost:4000/hook","signingSecret":"dev_signing_secret_replace_me"}'
```

Send an event:

```sh
curl -X POST http://localhost:3000/v1/events \
  -H 'content-type: application/json' \
  -H 'x-api-key: wh_dev_replace_me' \
  -H 'idempotency-key: order-123-created' \
  -d '{"type":"order.created","data":{"orderId":"123"}}'
```

The receiver gets `x-webhook-id`, `x-webhook-timestamp`, and `x-webhook-signature` headers. Verify the signature as HMAC-SHA256 of `<timestamp>.<raw request body>` with the endpoint secret. A successful receiver response is any 2xx status.

## Current behavior

- API keys are SHA-256 hashed before storage; events, endpoints, and deliveries are scoped by tenant ID.
- Duplicate idempotency keys return the original event without creating more deliveries.
- Event, delivery, and outbox rows commit together. The worker publishes outbox rows to BullMQ and retries failed HTTP deliveries with exponential backoff.
- Retries are at-least-once. A destination may receive a duplicate if it accepts a request but the worker loses the response; receivers should deduplicate using `x-webhook-id`.
- Tenant intake is limited by a Redis fixed window (default: 120 requests per 60 seconds). Tune `TENANT_RATE_LIMIT_MAX` and `TENANT_RATE_LIMIT_WINDOW_MS` before load measurements.
- Exhausted jobs are marked `dead` and appear at `GET /v1/dead-letter`.

This is a development baseline, not a production deployment. Before exposing it publicly, add destination SSRF protection with DNS/IP revalidation, secret encryption/rotation, TLS and deployment configuration, retention policies, stronger observability, and operational recovery procedures. Do not use the example credentials outside local development.

## Load measurement

`API_KEY=wh_dev_replace_me npm run loadtest` measures event acceptance throughput and p95 request latency for this machine and configuration. It does not measure successful end-to-end delivery throughput or delivery latency. Record machine details and the exact command with any results; do not use numbers in a resume until the full delivery path has been measured separately.
