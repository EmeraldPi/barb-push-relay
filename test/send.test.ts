import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { WorkerEnvironment } from '../src/index';
import { APNS_FIXTURE_BINDINGS } from './apns-fixture';

const token = 'ab'.repeat(32);
const currentSendKey =
  '94bc689e38d088c3d0f4f7c7e328ebb0fffd2be73dbc882189d9257c25b73f80';
const previousActivitySendKey =
  '0c075c77304b298f6c76070975f56ad7c7de6839f4fefca166797e4124c2d082';
const sandboxSendKey =
  '6d943ff5fde5ff940cf7b01200d53301b3baf9bcb66863dbd9eb05bfa8c4f5e6';
const fixtureTime = new Date('2026-12-03T00:00:00.000Z');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

interface MockApnsResponse {
  status?: number;
  reason?: string;
  apnsId?: string;
  retryAfter?: string;
}

async function withApnsMock<T>(
  handler: (request: Request) => Promise<Response>,
  run: (requests: Request[]) => Promise<T>,
): Promise<T> {
  const requests: Request[] = [];
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request =
        input instanceof Request && init === undefined
          ? input
          : new Request(input, init);
      requests.push(request);
      return handler(request);
    },
  );

  try {
    return await run(requests);
  } finally {
    vi.unstubAllGlobals();
  }
}

function apnsResponse({
  status = 200,
  reason,
  apnsId,
  retryAfter,
}: MockApnsResponse = {}): Response {
  const headers = new Headers();
  if (apnsId !== undefined) headers.set('apns-id', apnsId);
  if (retryAfter !== undefined) headers.set('retry-after', retryAfter);
  const body = reason === undefined ? null : JSON.stringify({ reason });
  if (body !== null) headers.set('content-type', 'application/json');
  return new Response(body, { status, headers });
}

function post(
  path: '/v1/send' | '/v1/activity',
  body: Record<string, unknown>,
  env: WorkerEnvironment = APNS_FIXTURE_BINDINGS,
): Promise<Response> {
  return worker.fetch(
    new Request(`https://relay.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
  );
}

function sendBody(data: Record<string, unknown> = {
  v: 1,
  type: 'test',
  rid: 'fixture-rid',
}): Record<string, unknown> {
  return {
    token,
    sendKey: currentSendKey,
    environment: 'production',
    topic: 'com.emeraldpi.barb',
    data,
  };
}

function activityBody(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    token,
    sendKey: previousActivitySendKey,
    environment: 'production',
    topic: 'com.emeraldpi.barb',
    event: 'update',
    contentState: { phase: 'thinking' },
    ...overrides,
  };
}

function payloadSizeSendBody(targetBytes: number): Record<string, unknown> {
  const data = { v: 1, type: 'test', rid: 'fixture-rid', padding: '' };
  const baselineBytes = new TextEncoder().encode(
    JSON.stringify({ ...data, aps: {} }),
  ).byteLength;
  return sendBody({
    ...data,
    padding: 'x'.repeat(targetBytes - baselineBytes),
  });
}

async function readJson(response: Response): Promise<unknown> {
  return response.json() as Promise<unknown>;
}

describe('POST /v1/send and /v1/activity', () => {
  it('forwards the alert fixture bytes and APNs headers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fixtureTime);

    await withApnsMock(
      async () => apnsResponse({ apnsId: 'fixture-alert-id' }),
      async (requests) => {
        const response = await post('/v1/send', {
          ...sendBody(),
          alert: { title: 'Fixture alert', body: 'Fixture body' },
          threadId: 'session-fixture',
          collapseId: 'collapse-fixture',
          interruptionLevel: 'active',
        });

        expect(response.status).toBe(200);
        expect(await readJson(response)).toEqual({
          ok: true,
          apnsStatus: 200,
          apnsId: 'fixture-alert-id',
        });
        expect(requests).toHaveLength(1);
        const outbound = requests[0];
        expect(outbound.url).toBe(
          `https://api.push.apple.com/3/device/${token}`,
        );
        expect(outbound.headers.get('authorization')).toMatch(/^bearer [^.]+\.[^.]+\.[^.]+$/);
        expect(outbound.headers.get('apns-topic')).toBe('com.emeraldpi.barb');
        expect(outbound.headers.get('apns-push-type')).toBe('alert');
        expect(outbound.headers.get('apns-priority')).toBe('10');
        expect(outbound.headers.get('apns-expiration')).toBe(
          String(Math.floor(fixtureTime.getTime() / 1000) + 3600),
        );
        expect(outbound.headers.get('apns-collapse-id')).toBe('collapse-fixture');
        expect(await outbound.text()).toBe(
          '{"v":1,"type":"test","rid":"fixture-rid","aps":{"alert":{"title":"Fixture alert","body":"Fixture body"},"sound":"default","thread-id":"session-fixture","interruption-level":"active"}}',
        );
      },
    );
    vi.useRealTimers();
  });

  it('sends silent requests as background pushes without alert content', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fixtureTime);

    await withApnsMock(async () => apnsResponse(), async (requests) => {
      const response = await post('/v1/send', {
        ...sendBody(),
        silent: true,
        alert: undefined,
      });

      expect(response.status).toBe(200);
      expect(requests).toHaveLength(1);
      expect(requests[0].headers.get('apns-push-type')).toBe('background');
      expect(requests[0].headers.get('apns-priority')).toBe('5');
      expect(requests[0].headers.get('apns-expiration')).toBe(
        String(Math.floor(fixtureTime.getTime() / 1000) + 3600),
      );
      expect(await requests[0].text()).toBe(
        '{"v":1,"type":"test","rid":"fixture-rid","aps":{"content-available":1}}',
      );
    });
  });

  it('sends activities to the live-activity topic with priority 5 by default', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fixtureTime);

    await withApnsMock(async () => apnsResponse(), async (requests) => {
      const response = await post('/v1/activity', activityBody());

      expect(response.status).toBe(200);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe(
        `https://api.push.apple.com/3/device/${token}`,
      );
      expect(requests[0].headers.get('apns-topic')).toBe(
        'com.emeraldpi.barb.push-type.liveactivity',
      );
      expect(requests[0].headers.get('apns-push-type')).toBe('liveactivity');
      expect(requests[0].headers.get('apns-priority')).toBe('5');
      expect(requests[0].headers.get('apns-expiration')).toBe('0');
      expect(await requests[0].text()).toBe(
        '{"aps":{"timestamp":1796256000,"event":"update","content-state":{"phase":"thinking"}}}',
      );
    });
    vi.useRealTimers();
  });

  it.each([
    ['end event', { event: 'end' }],
    ['waiting-approval state', { contentState: { phase: 'waiting-approval' } }],
  ])('uses priority 10 for an activity %s', async (_name, override) => {
    await withApnsMock(async () => apnsResponse(), async (requests) => {
      const response = await post(
        '/v1/activity',
        activityBody(override as Record<string, unknown>),
      );

      expect(response.status).toBe(200);
      expect(requests[0].headers.get('apns-priority')).toBe('10');
    });
  });

  it('accepts a 4096-byte APNs JSON payload and rejects 4097 before forwarding', async () => {
    const validBody = payloadSizeSendBody(4096);
    const oversizedBody = payloadSizeSendBody(4097);
    const validPayloadBytes = new TextEncoder().encode(
      JSON.stringify({
        ...validBody.data as Record<string, unknown>,
        aps: {},
      }),
    ).byteLength;
    const oversizedPayloadBytes = new TextEncoder().encode(
      JSON.stringify({
        ...oversizedBody.data as Record<string, unknown>,
        aps: {},
      }),
    ).byteLength;
    expect(validPayloadBytes).toBe(4096);
    expect(oversizedPayloadBytes).toBe(4097);

    await withApnsMock(async () => apnsResponse(), async (requests) => {
      const accepted = await post('/v1/send', validBody);
      expect(accepted.status).toBe(200);
      expect(new TextEncoder().encode(await requests[0].clone().text()).byteLength).toBe(
        4096,
      );

      const rejected = await post('/v1/send', oversizedBody);
      expect(rejected.status).toBe(413);
      expect(await readJson(rejected)).toEqual({
        ok: false,
        error: 'payload_too_large',
      });
      expect(requests).toHaveLength(1);
    });
  });

  it('ignores unknown send fields instead of treating them as activity data', async () => {
    await withApnsMock(async () => apnsResponse(), async (requests) => {
      const response = await post('/v1/send', {
        ...sendBody(),
        event: 'end',
        contentState: { phase: 'waiting-approval' },
        futureField: 'ignored',
      });

      expect(response.status).toBe(200);
      expect(await requests[0].text()).toBe(
        '{"v":1,"type":"test","rid":"fixture-rid","aps":{}}',
      );
    });
  });

  it('rejects a collapse ID that cannot be represented as an APNs header', async () => {
    await withApnsMock(async () => apnsResponse(), async (requests) => {
      const response = await post('/v1/send', {
        ...sendBody(),
        collapseId: 'invalid\r\nheader',
      });

      expect(response.status).toBe(400);
      expect(await readJson(response)).toEqual({
        ok: false,
        error: 'bad_request',
      });
      expect(requests).toHaveLength(0);
    });
  });

  it('returns APNs status, reason, ID, and retry-after without remapping failures', async () => {
    await withApnsMock(
      async () =>
        apnsResponse({
          status: 429,
          reason: 'FutureProviderThrottle',
          apnsId: 'fixture-throttled-id',
          retryAfter: '45',
        }),
      async () => {
        const response = await post('/v1/send', sendBody());

        expect(response.status).toBe(200);
        expect(await readJson(response)).toEqual({
          ok: false,
          apnsStatus: 429,
          reason: 'FutureProviderThrottle',
          apnsId: 'fixture-throttled-id',
          retryAfter: '45',
        });
      },
    );
  });

  it('maps an APNs timeout or network failure to 502 apns_unavailable', async () => {
    await withApnsMock(
      async () => {
        throw new Error('APNs timeout');
      },
      async (requests) => {
        const response = await post('/v1/send', sendBody());

        expect(response.status).toBe(502);
        expect(await readJson(response)).toEqual({
          ok: false,
          error: 'apns_unavailable',
        });
        expect(requests).toHaveLength(1);
      },
    );
  });

  it('maps an APNs response-body timeout to 502 apns_unavailable', async () => {
    await withApnsMock(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error('APNs response body timed out'));
            },
          }),
          { status: 200 },
        ),
      async () => {
        const response = await post('/v1/send', sendBody());

        expect(response.status).toBe(502);
        expect(await readJson(response)).toEqual({
          ok: false,
          error: 'apns_unavailable',
        });
      },
    );
  });

  it('caches provider JWTs for 40 minutes and refreshes at the boundary', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fixtureTime);
    const env: WorkerEnvironment = {
      ...APNS_FIXTURE_BINDINGS,
      APNS_TEAM_ID: 'TEAMCACHE01',
      APNS_KEY_ID: 'KEYCACHE001',
    };

    await withApnsMock(async () => apnsResponse(), async (requests) => {
      const first = await post('/v1/send', sendBody(), env);
      vi.setSystemTime(fixtureTime.getTime() + 40 * 60 * 1000 - 1);
      const beforeExpiry = await post('/v1/send', sendBody(), env);
      vi.setSystemTime(fixtureTime.getTime() + 40 * 60 * 1000);
      const atExpiry = await post('/v1/send', sendBody(), env);

      expect([first.status, beforeExpiry.status, atExpiry.status]).toEqual([
        200,
        200,
        200,
      ]);
      expect(requests).toHaveLength(3);
      const jwt = await Promise.all(
        requests.map((request) =>
          request.headers.get('authorization')!.slice('bearer '.length),
        ),
      );
      expect(jwt[0]).toBe(jwt[1]);
      expect(jwt[2]).not.toBe(jwt[0]);
      const claims = JSON.parse(
        Buffer.from(jwt[2].split('.')[1], 'base64url').toString('utf8'),
      ) as { iat: number };
      expect(claims.iat).toBe(
        Math.floor((fixtureTime.getTime() + 40 * 60 * 1000) / 1000),
      );
    });
    vi.useRealTimers();
  });

  it('selects the sandbox APNs endpoint for sandbox targets', async () => {
    await withApnsMock(async () => apnsResponse(), async (requests) => {
      const response = await post(
        '/v1/send',
        { ...sendBody(), environment: 'sandbox', sendKey: sandboxSendKey },
      );

      expect(response.status).toBe(200);
      expect(requests[0].url).toBe(
        `https://api.sandbox.push.apple.com/3/device/${token}`,
      );
    });
  });
});
