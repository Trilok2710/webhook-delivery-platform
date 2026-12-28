import { randomUUID } from 'node:crypto';

const baseUrl = process.env.BASE_URL ?? 'http://localhost:3000';
const apiKey = process.env.API_KEY;
const total = Number(process.env.TOTAL ?? 1_000);
const concurrency = Number(process.env.CONCURRENCY ?? 20);
if (!apiKey) throw new Error('Set API_KEY to the seeded tenant key.');
if (!Number.isInteger(total) || total < 1 || !Number.isInteger(concurrency) || concurrency < 1) throw new Error('TOTAL and CONCURRENCY must be positive integers.');

const latencies: number[] = [];
let cursor = 0;
let successes = 0;
let failures = 0;
const started = performance.now();
const worker = async (): Promise<void> => {
  while (true) {
    const index = cursor++;
    if (index >= total) return;
    const began = performance.now();
    try {
      const response = await fetch(`${baseUrl}/v1/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ type: 'load.test', data: { index } })
      });
      latencies.push(performance.now() - began);
      if (response.status === 202) successes++;
      else failures++;
      await response.arrayBuffer();
    } catch {
      failures++;
    }
  }
};
await Promise.all(Array.from({ length: Math.min(total, concurrency) }, worker));
const elapsedSeconds = (performance.now() - started) / 1_000;
latencies.sort((a, b) => a - b);
const p95 = latencies.length ? latencies[Math.ceil(latencies.length * 0.95) - 1] : NaN;
console.log(JSON.stringify({
  kind: 'event intake only; not end-to-end delivery throughput',
  total, concurrency, successes, failures,
  acceptedEventsPerSecond: Number((successes / elapsedSeconds).toFixed(2)),
  p95AcceptanceLatencyMs: Number(p95?.toFixed(2)),
  elapsedSeconds: Number(elapsedSeconds.toFixed(2))
}, null, 2));
