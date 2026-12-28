import { describe, expect, it } from 'vitest';
import { signPayload, verifySignature } from './signature.js';

describe('webhook signature', () => {
  it('creates and verifies a timestamped HMAC signature', () => {
    const signature = signPayload('local-secret', '1730000000', '{"type":"order.created"}');
    expect(signature).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(verifySignature('local-secret', '1730000000', '{"type":"order.created"}', signature)).toBe(true);
  });

  it('rejects a changed body or secret', () => {
    const signature = signPayload('local-secret', '1730000000', '{"ok":true}');
    expect(verifySignature('local-secret', '1730000000', '{"ok":false}', signature)).toBe(false);
    expect(verifySignature('wrong-secret', '1730000000', '{"ok":true}', signature)).toBe(false);
  });
});
