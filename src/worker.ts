import { Worker, Queue } from 'bullmq';
import { pool, closeDb } from './db.js';
import { redis } from './queue.js';
import { signPayload } from './signature.js';

type DeliveryJob = { deliveryId: string };
type DeliveryRow = { id: string; event_id: string; event_type: string; payload: unknown; url: string; signing_secret: string };

const queue = new Queue('webhook-delivery', { connection: redis });
const worker = new Worker<DeliveryJob>('webhook-delivery', async (job) => {
  const result = await pool.query(
    `SELECT d.id, e.id AS event_id, e.event_type, e.payload, ep.url, ep.signing_secret
     FROM deliveries d JOIN events e ON e.id=d.event_id JOIN endpoints ep ON ep.id=d.endpoint_id
     WHERE d.id=$1`, [job.data.deliveryId]
  );
  const row = result.rows[0] as DeliveryRow | undefined;
  if (!row) throw new Error('Delivery record not found.');
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const body = JSON.stringify({ id: row.event_id, type: row.event_type, data: row.payload, createdAt: new Date().toISOString() });
  const signature = signPayload(row.signing_secret, timestamp, body);
  let attemptRecorded = false;
  try {
    const response = await fetch(row.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'webhook-delivery/0.1',
        'x-webhook-id': row.event_id,
        'x-webhook-timestamp': timestamp,
        'x-webhook-signature': signature
      },
      body,
      signal: AbortSignal.timeout(10_000)
    });
    await pool.query(
      `UPDATE deliveries SET attempts=attempts+1, last_status_code=$2,
       status=CASE WHEN $3 THEN 'delivered' ELSE status END,
       delivered_at=CASE WHEN $3 THEN now() ELSE delivered_at END,
       last_error=CASE WHEN $3 THEN NULL ELSE $4 END WHERE id=$1`,
      [row.id, response.status, response.ok, response.ok ? null : `Destination returned HTTP ${response.status}`]
    );
    attemptRecorded = true;
    if (!response.ok) throw new Error(`Destination returned HTTP ${response.status}`);
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 1000) : 'Unknown delivery error';
    if (!attemptRecorded) {
      await pool.query('UPDATE deliveries SET attempts=attempts+1, last_error=$2 WHERE id=$1 AND status <> \'delivered\'', [row.id, message]);
    }
    throw error;
  }
}, { connection: redis, concurrency: 20 });

worker.on('failed', async (job, error) => {
  if (!job) return;
  const exhausted = job.attemptsMade >= (job.opts.attempts ?? 1);
  if (exhausted) {
    await pool.query('UPDATE deliveries SET status=\'dead\', last_error=$2 WHERE id=$1 AND status <> \'delivered\'', [job.data.deliveryId, error.message.slice(0, 1000)]);
  }
});

let publishing = false;
const publishPending = async (): Promise<void> => {
  if (publishing) return;
  publishing = true;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pending = await client.query(
      `SELECT o.id, o.delivery_id FROM outbox o WHERE o.published_at IS NULL
       ORDER BY o.created_at FOR UPDATE SKIP LOCKED LIMIT 100`
    );
    for (const item of pending.rows as Array<{ id: string; delivery_id: string }>) {
      await queue.add('deliver', { deliveryId: item.delivery_id }, { jobId: item.delivery_id });
      await client.query('UPDATE outbox SET published_at=now() WHERE id=$1', [item.id]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Outbox publish failed', error);
  } finally {
    client.release();
    publishing = false;
  }
};

const timer = setInterval(() => { void publishPending(); }, 500);
void publishPending();
console.log('Webhook delivery worker is running.');

const shutdown = async (): Promise<void> => {
  clearInterval(timer);
  await worker.close();
  await queue.close();
  await redis.quit();
  await closeDb();
  process.exit(0);
};
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
