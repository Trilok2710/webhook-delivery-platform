import { createHash, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { z } from 'zod';
import { config } from './config.js';
import { pool } from './db.js';
import { redis } from './queue.js';

declare module 'fastify' {
  interface FastifyRequest { tenantId?: string }
}

const app = Fastify({ logger: true, bodyLimit: 256 * 1024 });

app.addHook('preHandler', async (request, reply) => {
  if (request.url === '/health') return;
  const apiKey = request.headers['x-api-key'];
  if (typeof apiKey !== 'string' || apiKey.length < 12) {
    return reply.code(401).send({ error: 'Provide a valid x-api-key header.' });
  }
  const hash = createHash('sha256').update(apiKey).digest('hex');
  const result = await pool.query('SELECT id FROM tenants WHERE api_key_hash = $1', [hash]);
  const tenant = result.rows[0] as { id: string } | undefined;
  if (!tenant) return reply.code(401).send({ error: 'Invalid API key.' });
  request.tenantId = tenant.id;
  const bucket = Math.floor(Date.now() / config.TENANT_RATE_LIMIT_WINDOW_MS);
  const rateKey = `rate:${tenant.id}:${bucket}`;
  const count = Number(await redis.eval(
    "local n = redis.call('INCR', KEYS[1]); if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]); end; return n",
    1,
    rateKey,
    Math.ceil(config.TENANT_RATE_LIMIT_WINDOW_MS / 1000) + 1
  ));
  reply.header('x-ratelimit-limit', String(config.TENANT_RATE_LIMIT_MAX));
  reply.header('x-ratelimit-remaining', String(Math.max(0, config.TENANT_RATE_LIMIT_MAX - count)));
  if (count > config.TENANT_RATE_LIMIT_MAX) return reply.code(429).send({ error: 'Tenant rate limit exceeded.' });
});

app.get('/health', async () => {
  await pool.query('SELECT 1');
  await redis.ping();
  return { ok: true };
});

app.post('/v1/endpoints', async (request, reply) => {
  const body = z.object({ url: z.string().url(), signingSecret: z.string().min(16) }).safeParse(request.body);
  if (!body.success) return reply.code(400).send({ error: 'Expected a valid url and signingSecret of at least 16 characters.' });
  const url = new URL(body.data.url);
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    return reply.code(400).send({ error: 'Endpoints must use HTTPS except on localhost.' });
  }
  const id = randomUUID();
  await pool.query('INSERT INTO endpoints (id, tenant_id, url, signing_secret) VALUES ($1,$2,$3,$4)', [id, request.tenantId, body.data.url, body.data.signingSecret]);
  return reply.code(201).send({ id, url: body.data.url, enabled: true });
});

app.get('/v1/endpoints', async (request) => {
  const result = await pool.query('SELECT id, url, enabled, created_at FROM endpoints WHERE tenant_id = $1 ORDER BY created_at DESC', [request.tenantId]);
  return { endpoints: result.rows };
});

app.post('/v1/events', async (request, reply) => {
  const body = z.object({ type: z.string().min(1).max(200), data: z.unknown() }).safeParse(request.body);
  const idempotencyKey = request.headers['idempotency-key'];
  if (!body.success) return reply.code(400).send({ error: 'Expected type and data fields.' });
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 200) {
    return reply.code(400).send({ error: 'Provide an Idempotency-Key header (1–200 characters).' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO events (id, tenant_id, idempotency_key, event_type, payload)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [randomUUID(), request.tenantId, idempotencyKey, body.data.type, JSON.stringify(body.data.data)]
    );
    let eventId = inserted.rows[0]?.id as string | undefined;
    const duplicate = !eventId;
    if (!eventId) {
      const found = await client.query('SELECT id FROM events WHERE tenant_id = $1 AND idempotency_key = $2', [request.tenantId, idempotencyKey]);
      eventId = found.rows[0]?.id as string | undefined;
    }
    if (!eventId) throw new Error('Could not resolve event after idempotency conflict.');
    if (!duplicate) {
      const endpoints = await client.query('SELECT id FROM endpoints WHERE tenant_id = $1 AND enabled = true', [request.tenantId]);
      for (const endpoint of endpoints.rows as Array<{ id: string }>) {
        const deliveryId = randomUUID();
        await client.query('INSERT INTO deliveries (id, tenant_id, event_id, endpoint_id) VALUES ($1,$2,$3,$4)', [deliveryId, request.tenantId, eventId, endpoint.id]);
        await client.query('INSERT INTO outbox (id, delivery_id) VALUES ($1,$2)', [randomUUID(), deliveryId]);
      }
    }
    await client.query('COMMIT');
    return reply.code(duplicate ? 200 : 202).send({ eventId, accepted: !duplicate, duplicate });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

app.get('/v1/deliveries', async (request) => {
  const result = await pool.query(
    `SELECT d.id, d.event_id, d.endpoint_id, d.status, d.attempts, d.last_status_code, d.last_error, d.delivered_at, d.created_at
     FROM deliveries d WHERE d.tenant_id = $1 ORDER BY d.created_at DESC LIMIT 100`, [request.tenantId]
  );
  return { deliveries: result.rows };
});

app.get('/v1/dead-letter', async (request) => {
  const result = await pool.query(
    `SELECT id, event_id, endpoint_id, attempts, last_status_code, last_error, created_at
     FROM deliveries WHERE tenant_id = $1 AND status = 'dead' ORDER BY created_at DESC LIMIT 100`, [request.tenantId]
  );
  return { deliveries: result.rows };
});

app.addHook('onClose', async () => { await redis.quit(); });
await app.listen({ port: config.PORT, host: config.HOST });
