import { describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { verifySendKey } from '../src/auth';
import type { WorkerEnvironment } from '../src/index';

const tokenUpper = 'AB'.repeat(32);
const tokenLower = tokenUpper.toLowerCase();
const currentSendKey =
  '94bc689e38d088c3d0f4f7c7e328ebb0fffd2be73dbc882189d9257c25b73f80';
const previousSendKey =
  '11629ed498e6e6c51decc64799c5df52f9a778004c9364506f5cd08ae592ae42';
const target = {
  token: tokenUpper,
  kind: 'alert',
  environment: 'production',
  topic: 'com.emeraldpi.barb',
};

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://relay.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function register(
  token: string,
  bindings: WorkerEnvironment = {
    RELAY_MASTER_SECRET: 'fixture-current',
    APNS_ALLOWED_TOPICS: 'com.emeraldpi.barb',
  },
  headers: Record<string, string> = {},
) {
  return worker.fetch(
    post('/v1/register', { ...target, token }, headers),
    bindings,
  );
}

describe('POST /v1/register', () => {
  it('returns the exact v1 HMAC-SHA256 vector using the current secret', async () => {
    const response = await register(
      tokenUpper,
      {
        RELAY_MASTER_SECRET: 'fixture-current',
        RELAY_MASTER_SECRET_PREV: 'fixture-prev',
        RELAY_REGISTER_SECRET: 'fixture-register',
        APNS_ALLOWED_TOPICS: 'com.emeraldpi.barb',
      },
      { authorization: 'Bearer fixture-register' },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, sendKey: currentSendKey });
  });

  it('derives the same send key for uppercase and lowercase token hex', async () => {
    const bindings = {
      RELAY_MASTER_SECRET: 'fixture-current',
      APNS_ALLOWED_TOPICS: 'com.emeraldpi.barb',
    };
    const [uppercase, lowercase] = await Promise.all([
      register(tokenUpper, bindings),
      register(tokenLower, bindings),
    ]);

    expect(await uppercase.json()).toEqual(await lowercase.json());
  });

  it('requires the configured registration bearer secret', async () => {
    const response = await register(
      tokenUpper,
      {
        RELAY_MASTER_SECRET: 'fixture-current',
        RELAY_REGISTER_SECRET: 'fixture-register',
        APNS_ALLOWED_TOPICS: 'com.emeraldpi.barb',
      },
      { authorization: 'Bearer wrong-secret' },
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, error: 'unauthorized' });
  });

  it('rejects malformed JSON and invalid registration parameters', async () => {
    const bindings = {
      RELAY_MASTER_SECRET: 'fixture-current',
      APNS_ALLOWED_TOPICS: 'com.emeraldpi.barb',
    };
    const malformedJson = await worker.fetch(
      post('/v1/register', '{not-json'),
      bindings,
    );
    const invalidToken = await worker.fetch(
      post('/v1/register', { ...target, token: 'ab'.repeat(31) }),
      bindings,
    );

    expect(malformedJson.status).toBe(400);
    expect(await malformedJson.json()).toEqual({
      ok: false,
      error: 'bad_request',
    });
    expect(invalidToken.status).toBe(400);
    expect(await invalidToken.json()).toEqual({
      ok: false,
      error: 'bad_request',
    });
  });

  it('fails closed without the current master secret', async () => {
    const response = await register(tokenUpper, {
      APNS_ALLOWED_TOPICS: 'com.emeraldpi.barb',
    });

    expect(response.status).toBe(500);
    expect(await response.text()).toBe('');
  });

  it('fails closed when the current master secret is empty', async () => {
    const response = await register(tokenUpper, {
      RELAY_MASTER_SECRET: '',
      APNS_ALLOWED_TOPICS: 'com.emeraldpi.barb',
    });

    expect(response.status).toBe(500);
    expect(await response.text()).toBe('');
  });

  it('rejects a topic outside the exact configured allowlist', async () => {
    const response = await worker.fetch(
      post('/v1/register', { ...target, topic: 'com.emeraldpi.other' }),
      {
        RELAY_MASTER_SECRET: 'fixture-current',
        APNS_ALLOWED_TOPICS: 'com.emeraldpi.barb',
      },
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      ok: false,
      error: 'topic_not_allowed',
    });
  });

  it('does not allow empty topics from blank allowlist entries', async () => {
    const response = await worker.fetch(
      post('/v1/register', { ...target, topic: '' }),
      {
        RELAY_MASTER_SECRET: 'fixture-current',
        APNS_ALLOWED_TOPICS: 'com.emeraldpi.barb,',
      },
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      ok: false,
      error: 'topic_not_allowed',
    });
  });
});

describe('send-key verification', () => {
  it('accepts current and configured PREV keys, but not an unconfigured PREV key', async () => {
    const currentAccepted = await verifySendKey(
      { current: 'fixture-current' },
      'alert',
      'production',
      'com.emeraldpi.barb',
      tokenUpper,
      currentSendKey,
    );
    const previousAccepted = await verifySendKey(
      { current: 'fixture-current', previous: 'fixture-prev' },
      'alert',
      'production',
      'com.emeraldpi.barb',
      tokenUpper,
      previousSendKey,
    );
    const previousWithoutSecret = await verifySendKey(
      { current: 'fixture-current' },
      'alert',
      'production',
      'com.emeraldpi.barb',
      tokenUpper,
      previousSendKey,
    );

    expect(currentAccepted).toBe(true);
    expect(previousAccepted).toBe(true);
    expect(previousWithoutSecret).toBe(false);
  });

  it('rejects a staging-derived key and a key for a changed tuple before APNs', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);

    try {
      const env: WorkerEnvironment = {
        RELAY_MASTER_SECRET: 'fixture-current',
        RELAY_MASTER_SECRET_PREV: 'fixture-prev',
        APNS_ALLOWED_TOPICS: 'com.emeraldpi.barb',
      };
      const stagingKey =
        '510d503bf9189393c5ee9bf0a11f2d0d00bc2c0016e766e79956175e5448bfdd';
      const stagingResponse = await worker.fetch(
        post('/v1/send', { ...target, sendKey: stagingKey }),
        env,
      );
      const changedTupleResponse = await worker.fetch(
        post('/v1/send', {
          ...target,
          environment: 'sandbox',
          sendKey: currentSendKey,
        }),
        env,
      );

      expect(stagingResponse.status).toBe(403);
      expect(await stagingResponse.json()).toEqual({
        ok: false,
        error: 'invalid_send_key',
      });
      expect(changedTupleResponse.status).toBe(403);
      expect(await changedTupleResponse.json()).toEqual({
        ok: false,
        error: 'invalid_send_key',
      });
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
