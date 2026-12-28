import { createHash, randomUUID } from 'node:crypto';
import { config } from './config.js';
import { pool, closeDb } from './db.js';

if (!config.SEED_TENANT_API_KEY) {
  throw new Error('Set SEED_TENANT_API_KEY in .env first.');
}

const tenantId = randomUUID();
const keyHash = createHash('sha256').update(config.SEED_TENANT_API_KEY).digest('hex');
try {
  const existing = await pool.query('SELECT id FROM tenants WHERE api_key_hash = $1', [keyHash]);
  if (existing.rowCount === 0) {
    await pool.query('INSERT INTO tenants (id, name, api_key_hash) VALUES ($1, $2, $3)', [tenantId, 'Local development tenant', keyHash]);
    console.log(`Created tenant ${tenantId}. Add an endpoint with POST /v1/endpoints.`);
  } else {
    console.log(`Local tenant already exists (${existing.rows[0].id}).`);
  }
} finally {
  await closeDb();
}
