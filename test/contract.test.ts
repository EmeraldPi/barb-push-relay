import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { APNS_FIXTURE_BINDINGS } from './apns-fixture';
import {
  buildApnsPayload,
  tokenSha256,
} from '../wire/v1';
import type {
  ActivityRequest,
  ApnsMock,
  FixtureConfig,
  FixtureRequest,
  FixtureStep,
  Environment as WireEnvironment,
  PluginClass,
  RequestFixture,
  SendRequest,
  SequenceFixture,
} from '../wire/v1';
import type { WorkerEnvironment } from '../src/index';

const requestsDirectory = fileURLToPath(
  new URL('../wire/fixtures/v1/requests/', import.meta.url),
);
const sequencesDirectory = fileURLToPath(
  new URL('../wire/fixtures/v1/sequences/', import.meta.url),
);
const sourceDirectory = fileURLToPath(new URL('../src/', import.meta.url));
const wranglerConfigPath = fileURLToPath(new URL('../wrangler.toml', import.meta.url));
const fixtureClock = new Date('2026-12-03T00:00:00.000Z');
const pluginClasses = new Set<PluginClass>([
  'ok',
  'bug',
  'relay-fault',
  'token-dead',
  're-key',
  'throttled',
  'transient',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateConfig(config: unknown): FixtureConfig {
  if (config === undefined) return {};
  if (!isRecord(config)) {
    throw new Error('fixture config must be an object');
  }

  for (const [key, value] of Object.entries(config)) {
    if (key !== 'registerSecret' && key !== 'prevSecret') {
      throw new Error(`unknown fixture config key: ${key}`);
    }
    if (typeof value !== 'string') {
      throw new Error(`fixture config ${key} must be a string`);
    }
  }

  return config as FixtureConfig;
}

function parseStep(value: unknown): FixtureStep {
  if (!isRecord(value)) {
    throw new Error('fixture step must be an object');
  }

  if (!isRecord(value.request)) {
    throw new Error('fixture step request must be an object');
  }

  const request = value.request;
  if (
    typeof request.method !== 'string' ||
    request.method.length === 0 ||
    typeof request.path !== 'string' ||
    !request.path.startsWith('/') ||
    !isRecord(request.headers) ||
    !Object.values(request.headers).every((header) => typeof header === 'string') ||
    !Object.hasOwn(request, 'body')
  ) {
    throw new Error('fixture step request is malformed');
  }

  const apnsMock = value.apnsMock;
  if (apnsMock !== undefined && apnsMock !== null) {
    const isUnreachable = isRecord(apnsMock) && apnsMock.unreachable === true;
    const isApnsResponse =
      isRecord(apnsMock) &&
      typeof apnsMock.status === 'number' &&
      Number.isInteger(apnsMock.status) &&
      apnsMock.status >= 100 &&
      apnsMock.status <= 599 &&
      ['reason', 'apnsId', 'retryAfter'].every(
        (key) =>
          apnsMock[key] === undefined || typeof apnsMock[key] === 'string',
      );
    if (!isUnreachable && !isApnsResponse) {
      throw new Error('fixture step apnsMock is malformed');
    }
  }

  if (
    !isRecord(value.response) ||
    !Number.isInteger(value.response.status) ||
    typeof value.response.status !== 'number' ||
    value.response.status < 100 ||
    value.response.status > 599 ||
    !Object.hasOwn(value.response, 'body')
  ) {
    throw new Error('fixture step response must include a valid status and body');
  }
  if (typeof value.pluginClass !== 'string' || !pluginClasses.has(value.pluginClass as PluginClass)) {
    throw new Error('fixture step has an invalid pluginClass');
  }
  if (value.edge !== undefined && value.edge !== 'rate_limited') {
    throw new Error('fixture step has an invalid edge adapter');
  }

  return value as unknown as FixtureStep;
}

function parseRequestFixture(value: unknown): RequestFixture {
  if (!isRecord(value)) {
    throw new Error('request fixture must be an object');
  }
  if (typeof value.name !== 'string' || value.name.length === 0) {
    throw new Error('request fixture name must be a non-empty string');
  }
  validateConfig(value.config);
  if (value.supersededBy !== undefined && typeof value.supersededBy !== 'string') {
    throw new Error('supersededBy must be a string');
  }

  return {
    ...parseStep(value),
    name: value.name,
    ...(value.config === undefined ? {} : { config: value.config as FixtureConfig }),
    ...(value.supersededBy === undefined
      ? {}
      : { supersededBy: value.supersededBy }),
  };
}

function parseSequenceFixture(value: unknown): SequenceFixture {
  if (!isRecord(value)) {
    throw new Error('sequence fixture must be an object');
  }
  if (typeof value.name !== 'string' || value.name.length === 0) {
    throw new Error('sequence fixture name must be a non-empty string');
  }
  validateConfig(value.config);
  if (value.supersededBy !== undefined && typeof value.supersededBy !== 'string') {
    throw new Error('supersededBy must be a string');
  }
  if (!Array.isArray(value.steps) || value.steps.length === 0) {
    throw new Error('sequence fixture steps must be a non-empty array');
  }

  return {
    name: value.name,
    steps: value.steps.map(parseStep),
    ...(value.config === undefined ? {} : { config: value.config as FixtureConfig }),
    ...(value.supersededBy === undefined
      ? {}
      : { supersededBy: value.supersededBy }),
  };
}

async function readFixtureFiles(directory: string): Promise<unknown[]> {
  let files: string[];
  try {
    files = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  return Promise.all(
    files
      .filter((file) => file.endsWith('.json'))
      .sort()
      .map(async (file) =>
        JSON.parse(await readFile(`${directory}/${file}`, 'utf8')) as unknown,
      ),
  );
}

function createBindings(config?: FixtureConfig): WorkerEnvironment {
  const validated = validateConfig(config);
  return {
    ...APNS_FIXTURE_BINDINGS,
    RELAY_MASTER_SECRET: 'fixture-current',
    APNS_ALLOWED_TOPICS: 'com.emeraldpi.barb',
    ...(validated.registerSecret === undefined
      ? {}
      : { RELAY_REGISTER_SECRET: validated.registerSecret }),
    ...(validated.prevSecret === undefined
      ? {}
      : { RELAY_MASTER_SECRET_PREV: validated.prevSecret }),
  };
}

interface ClientReplayState {
  sendKey?: string;
}

function rememberRegisterSendKey(
  path: string,
  body: unknown,
  clientState: ClientReplayState,
): void {
  if (
    path === '/v1/register' &&
    isRecord(body) &&
    body.ok === true &&
    typeof body.sendKey === 'string'
  ) {
    clientState.sendKey = body.sendKey;
  }
}

function requestWithClientState(
  request: FixtureRequest,
  clientState: ClientReplayState,
): FixtureRequest {
  if (
    clientState.sendKey === undefined ||
    (request.path !== '/v1/send' && request.path !== '/v1/activity')
  ) {
    return request;
  }

  let body: unknown;
  try {
    body =
      typeof request.body === 'string'
        ? JSON.parse(request.body)
        : request.body;
  } catch {
    return request;
  }
  if (!isRecord(body)) return request;

  const updatedBody = { ...body, sendKey: clientState.sendKey };
  return {
    ...request,
    body: typeof request.body === 'string' ? JSON.stringify(updatedBody) : updatedBody,
  };
}

function makeRequest(request: FixtureRequest): Request {
  const body =
    request.body === null
      ? null
      : typeof request.body === 'string'
        ? request.body
        : JSON.stringify(request.body);

  return new Request(`https://relay.test${request.path}`, {
    method: request.method,
    headers: request.headers,
    body,
  });
}

function expectNoCors(response: Response) {
  const corsHeaders: string[] = [];
  response.headers.forEach((_value, header) => {
    if (header.toLowerCase().startsWith('access-control-')) {
      corsHeaders.push(header);
    }
  });
  expect(corsHeaders).toEqual([]);
}

async function replayStep(
  step: FixtureStep,
  name: string,
  bindings: WorkerEnvironment,
  clientState: ClientReplayState,
) {
  const request = requestWithClientState(step.request, clientState);
  const apnsMock: ApnsMock = step.apnsMock ?? null;
  let apnsCalls = 0;
  const originalFetch = globalThis.fetch;

  vi.stubGlobal('fetch', async () => {
    apnsCalls += 1;
    if (apnsMock === null) {
      throw new Error(`fixture ${name} made an unexpected APNs request`);
    }
    if (apnsCalls > 1) {
      throw new Error(`fixture ${name} consumed more than one APNs mock`);
    }
    if ('unreachable' in apnsMock) {
      throw new Error('mock APNs is unreachable');
    }

    const headers = new Headers();
    if (apnsMock.apnsId !== undefined) {
      headers.set('apns-id', apnsMock.apnsId);
    }
    if (apnsMock.retryAfter !== undefined) {
      headers.set('retry-after', apnsMock.retryAfter);
    }
    const body =
      apnsMock.reason === undefined
        ? null
        : JSON.stringify({ reason: apnsMock.reason });
    if (body !== null) {
      headers.set('content-type', 'application/json');
    }
    return new Response(body, { status: apnsMock.status, headers });
  });

  try {
    const response =
      step.edge === 'rate_limited'
        ? new Response(JSON.stringify({ ok: false, error: 'rate_limited' }), {
            status: 429,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          })
        : await worker.fetch(makeRequest(request), bindings);
    expectNoCors(response);
    const responseText = await response.text();
    const body = responseText.length === 0 ? null : JSON.parse(responseText);
    rememberRegisterSendKey(request.path, body, clientState);
    return { response, body, bindings, apnsCalls, request, clock: Date.now() };
  } finally {
    vi.stubGlobal('fetch', originalFetch);
  }
}

async function replayRequestFixture(fixture: RequestFixture) {
  const bindings = createBindings(validateConfig(fixture.config));
  return withFixtureClock(() => replayStep(fixture, fixture.name, bindings, {}));
}

async function replaySequenceFixture(fixture: SequenceFixture) {
  const bindings = createBindings(validateConfig(fixture.config));
  const clientState: ClientReplayState = {};
  return withFixtureClock(async () => {
    const replays = [];
    for (const [index, step] of fixture.steps.entries()) {
      replays.push(
        await replayStep(step, `${fixture.name}[${index}]`, bindings, clientState),
      );
    }
    return { bindings, clientState, replays };
  });
}

async function withFixtureClock<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(fixtureClock);
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

async function readSourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const contents = await Promise.all(
    entries.map(async (entry) => {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) return readSourceFiles(path);
      if (!entry.isFile() || !entry.name.endsWith('.ts')) return [];
      return [await readFile(path, 'utf8')];
    }),
  );
  return contents.flat();
}

describe('v1 fixture contract', () => {
  it('replays every request fixture against the Worker', async () => {
    const values = await readFixtureFiles(requestsDirectory);
    const fixtures = values.map(parseRequestFixture);
    expect(fixtures.length).toBeGreaterThan(0);

    for (const fixture of fixtures) {
      const replay = await replayRequestFixture(fixture);
      expect(replay.response.status, fixture.name).toBe(fixture.response.status);
      expect(replay.body, fixture.name).toEqual(fixture.response.body);
      expect(replay.apnsCalls, fixture.name).toBe(
        fixture.apnsMock == null ? 0 : 1,
      );
    }
  });

  it('exposes sandbox and production as the v1 wire environments', () => {
    const environment: WireEnvironment = 'production';
    expect(environment).toBe('production');
  });

  it('rejects unknown config keys before replay', () => {
    expect(() =>
      parseRequestFixture({
        name: 'invalid-config',
        config: { unexpected: 'not-a-secret' },
        request: { method: 'GET', path: '/health', headers: {}, body: null },
        response: { status: 200, body: {} },
        pluginClass: 'ok',
      }),
    ).toThrow('unknown fixture config key: unexpected');
  });

  it('rejects malformed request and sequence steps before replay', () => {
    expect(() =>
      parseRequestFixture({
        name: 'bad-path',
        request: { method: 'GET', path: 'health', headers: {}, body: null },
        response: { status: 200, body: {} },
        pluginClass: 'ok',
      }),
    ).toThrow('fixture step request is malformed');

    expect(() =>
      parseSequenceFixture({
        name: 'empty-sequence',
        steps: [],
      }),
    ).toThrow('sequence fixture steps must be a non-empty array');
  });

  it('rejects unsupported fixture edge adapters before replay', () => {
    expect(() =>
      parseRequestFixture({
        name: 'unsupported-edge',
        edge: 'worker-rate-limiter',
        request: { method: 'POST', path: '/v1/register', headers: {}, body: {} },
        response: { status: 429, body: { ok: false, error: 'rate_limited' } },
        pluginClass: 'throttled',
      }),
    ).toThrow('fixture step has an invalid edge adapter');
  });

  it('starts each configured and unconfigured fixture with fresh bindings', async () => {
    const values = await readFixtureFiles(requestsDirectory);
    const fixtures = values.map(parseRequestFixture);
    const configured = fixtures.find((fixture) => fixture.config !== undefined);
    const unconfigured = fixtures.find((fixture) => fixture.config === undefined);

    expect(configured).toBeDefined();
    expect(unconfigured).toBeDefined();

    const configuredReplay = await replayRequestFixture(configured!);
    expect(configuredReplay.bindings.RELAY_REGISTER_SECRET).toBe('fixture-register');
    expect(configuredReplay.bindings.RELAY_MASTER_SECRET_PREV).toBe('fixture-prev');

    const unconfiguredReplay = await replayRequestFixture(unconfigured!);
    expect(Object.hasOwn(unconfiguredReplay.bindings, 'RELAY_REGISTER_SECRET')).toBe(false);
    expect(Object.hasOwn(unconfiguredReplay.bindings, 'RELAY_MASTER_SECRET_PREV')).toBe(false);
  });

  it('replays every ordered sequence with a shared configuration and client state', async () => {
    const values = await readFixtureFiles(sequencesDirectory);
    const sequences = values.map(parseSequenceFixture);
    expect(sequences.length).toBeGreaterThan(0);

    for (const sequence of sequences) {
      const replay = await replaySequenceFixture(sequence);
      expect(replay.replays).toHaveLength(sequence.steps.length);
      expect(replay.replays.map((step) => step.response.status)).toEqual(
        sequence.steps.map((step) => step.response.status),
      );
      expect(replay.replays.map((step) => step.body)).toEqual(
        sequence.steps.map((step) => step.response.body),
      );
      expect(replay.replays.every((step) => step.bindings === replay.bindings)).toBe(true);
      expect(
        replay.replays.map((step) => step.apnsCalls),
      ).toEqual(sequence.steps.map((step) => (step.apnsMock == null ? 0 : 1)));
      expect(replay.bindings.RELAY_REGISTER_SECRET).toBe(
        sequence.config?.registerSecret,
      );
      expect(replay.bindings.RELAY_MASTER_SECRET_PREV).toBe(
        sequence.config?.prevSecret,
      );
      expect(replay.replays.map((step) => step.clock)).toEqual(
        sequence.steps.map(() => fixtureClock.getTime()),
      );
    }

    expect(() =>
      parseSequenceFixture({
        name: 'invalid-sequence-config',
        config: { extra: 'not-allowed' },
        steps: [
          {
            request: {
              method: 'GET',
              path: '/health',
              headers: {},
              body: null,
            },
            response: { status: 200, body: {} },
            pluginClass: 'ok',
          },
        ],
      }),
    ).toThrow('unknown fixture config key: extra');
  });

  it('includes every required APNs result, relay error, route, and recovery sequence', async () => {
    const requestFixtures = (await readFixtureFiles(requestsDirectory)).map(
      parseRequestFixture,
    );
    const sequenceFixtures = (await readFixtureFiles(sequencesDirectory)).map(
      parseSequenceFixture,
    );
    const apnsOutcomes = new Set(
      requestFixtures.flatMap((fixture) =>
        fixture.apnsMock !== undefined &&
        fixture.apnsMock !== null &&
        'status' in fixture.apnsMock
          ? [
              `${fixture.apnsMock.status}:${fixture.apnsMock.reason ?? ''}`,
            ]
          : [],
      ),
    );
    const requiredApnsOutcomes = [
      '200:',
      '400:BadDeviceToken',
      '400:DeviceTokenNotForTopic',
      '400:PayloadTooLarge',
      '410:Unregistered',
      '403:ExpiredProviderToken',
      '403:InvalidProviderToken',
      '429:TooManyRequests',
      '500:InternalServerError',
      '503:ServiceUnavailable',
    ];
    expect([...apnsOutcomes].sort()).toEqual([...requiredApnsOutcomes].sort());

    const expectedApnsClasses: Record<string, PluginClass> = {
      '200:': 'ok',
      '400:BadDeviceToken': 'token-dead',
      '400:DeviceTokenNotForTopic': 'token-dead',
      '400:PayloadTooLarge': 'bug',
      '410:Unregistered': 'token-dead',
      '403:ExpiredProviderToken': 'relay-fault',
      '403:InvalidProviderToken': 'relay-fault',
      '429:TooManyRequests': 'throttled',
      '500:InternalServerError': 'transient',
      '503:ServiceUnavailable': 'transient',
    };
    for (const fixture of requestFixtures) {
      if (
        fixture.apnsMock !== undefined &&
        fixture.apnsMock !== null &&
        'status' in fixture.apnsMock
      ) {
        const outcome = `${fixture.apnsMock.status}:${fixture.apnsMock.reason ?? ''}`;
        expect(fixture.pluginClass, fixture.name).toBe(
          expectedApnsClasses[outcome],
        );
      }
    }

    const relayErrors = new Set<string>();
    for (const fixture of requestFixtures) {
      if (
        isRecord(fixture.response.body) &&
        fixture.response.body.ok === false &&
        typeof fixture.response.body.error === 'string'
      ) {
        relayErrors.add(fixture.response.body.error);
      }
    }
    for (const fixture of sequenceFixtures) {
      for (const step of fixture.steps) {
        if (
          isRecord(step.response.body) &&
          step.response.body.ok === false &&
          typeof step.response.body.error === 'string'
        ) {
          relayErrors.add(step.response.body.error);
        }
      }
    }
    expect([...relayErrors].sort()).toEqual(
      [
        'apns_unavailable',
        'bad_request',
        'invalid_send_key',
        'payload_too_large',
        'rate_limited',
        'topic_not_allowed',
        'unauthorized',
      ].sort(),
    );

    const paths = new Set(
      requestFixtures.map((fixture) => fixture.request.path),
    );
    expect(paths).toContain('/v1/register');
    expect(paths).toContain('/v1/send');
    expect(paths).toContain('/v1/activity');
    expect(
      requestFixtures.find((fixture) => fixture.name === 'send-unknown-fields-ignored'),
    ).toBeDefined();
    expect(sequenceFixtures.map((fixture) => fixture.name).sort()).toEqual(
      [
        'health-sequence',
        'invalid-key-register-then-send',
        'previous-master-send-key-accepted',
      ].sort(),
    );
  });

  it('feeds a register response sendKey into the next client send request', async () => {
    const sendKey = 'fixture-derived-send-key';
    const clientState: ClientReplayState = {};
    rememberRegisterSendKey(
      '/v1/register',
      { ok: true, sendKey },
      clientState,
    );
    const request = requestWithClientState(
      {
        method: 'POST',
        path: '/v1/send',
        headers: { 'content-type': 'application/json' },
        body: { token: 'ab'.repeat(32), sendKey: 'fixture-literal-send-key' },
      },
      clientState,
    );

    expect(request.body).toEqual({
      token: 'ab'.repeat(32),
      sendKey,
    });
  });

  it('pins the health response contract and version', async () => {
    const response = await worker.fetch(
      new Request('https://relay.test/health'),
      createBindings(),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      contract: ['v1'],
      version: '0.1.0',
    });
    expectNoCors(response);
  });

  it('rejects request bodies larger than 8 KiB', async () => {
    const atLimit = await worker.fetch(
      new Request('https://relay.test/not-implemented', {
        method: 'POST',
        body: 'x'.repeat(8192),
      }),
      createBindings(),
    );
    expect(atLimit.status).toBe(404);

    const response = await worker.fetch(
      new Request('https://relay.test/v1/send', {
        method: 'POST',
        body: 'x'.repeat(8193),
      }),
      createBindings(),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: 'bad_request' });
    expectNoCors(response);

    const multibyteOverLimit = await worker.fetch(
      new Request('https://relay.test/not-implemented', {
        method: 'POST',
        body: 'é'.repeat(4097),
      }),
      createBindings(),
    );
    expect(multibyteOverLimit.status).toBe(400);
  });

  it('keeps console calls out of relay source', async () => {
    const sources = await readSourceFiles(sourceDirectory);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.join('\n')).not.toMatch(/\bconsole\s*\./);
  });

  it('keeps Wrangler configuration free of account IDs and secret values', async () => {
    const config = await readFile(wranglerConfigPath, 'utf8');
    expect(config).not.toMatch(/^\s*account_id\s*=/m);
    expect(config).not.toMatch(
      /RELAY_(?:MASTER_SECRET|REGISTER_SECRET)|APNS_(?:TEAM_ID|KEY_ID|PRIVATE_KEY|ALLOWED_TOPICS)/,
    );
    expect(config).toMatch(/\[observability\][\s\S]*?\benabled\s*=\s*false/);
  });

  it('builds the alert payload without transport credentials or collapse ID', () => {
    const request: SendRequest = {
      token: 'ab'.repeat(32),
      sendKey: 'fixture-send-key',
      environment: 'production',
      topic: 'com.emeraldpi.barb',
      alert: { title: 'Reply ready', body: 'A reply is ready' },
      data: {
        v: 1,
        type: 'reply',
        rid: 'registration-1',
        sessionKey: 'session-1',
        agentId: 'main',
      },
      threadId: 'session-1',
      collapseId: 'collapse-1',
      interruptionLevel: 'active',
    };

    expect(buildApnsPayload(request, 1_735_689_600)).toEqual({
      aps: {
        alert: { title: 'Reply ready', body: 'A reply is ready' },
        sound: 'default',
        'thread-id': 'session-1',
        'interruption-level': 'active',
      },
      v: 1,
      type: 'reply',
      rid: 'registration-1',
      sessionKey: 'session-1',
      agentId: 'main',
    });
  });

  it('builds a silent payload with content-available and no alert', () => {
    const request: SendRequest = {
      token: 'ab'.repeat(32),
      sendKey: 'fixture-send-key',
      environment: 'sandbox',
      topic: 'com.emeraldpi.barb',
      data: { v: 1, type: 'test', rid: 'registration-2' },
      silent: true,
    };

    expect(buildApnsPayload(request, 1_735_689_600)).toEqual({
      aps: { 'content-available': 1 },
      v: 1,
      type: 'test',
      rid: 'registration-2',
    });
  });

  it('keeps custom data from overriding the APNs aps envelope', () => {
    const request: SendRequest = {
      token: 'ab'.repeat(32),
      sendKey: 'fixture-send-key',
      environment: 'production',
      topic: 'com.emeraldpi.barb',
      alert: { title: 'Reply ready', body: 'A reply is ready' },
      data: {
        v: 1,
        type: 'test',
        rid: 'registration-3',
        aps: { alert: 'not-the-contract-envelope' },
      },
    };

    expect(buildApnsPayload(request, 1_735_689_600).aps).toEqual({
      alert: { title: 'Reply ready', body: 'A reply is ready' },
      sound: 'default',
    });
  });

  it('builds an activity payload with the supplied timestamp and activity fields', () => {
    const request: ActivityRequest = {
      token: 'ab'.repeat(32),
      sendKey: 'fixture-send-key',
      environment: 'production',
      topic: 'com.emeraldpi.barb',
      event: 'update',
      contentState: { phase: 'thinking', startedAt: '2026-12-03T00:00:00Z' },
      attributesType: 'BarbRunAttributes',
      attributes: { sessionKey: 'session-1', agentName: 'Barb' },
      alert: { title: 'Run updated', body: 'Working' },
      staleDate: 1_735_689_900,
      dismissalDate: 1_735_693_200,
    };

    expect(buildApnsPayload(request, 1_735_689_600)).toEqual({
      aps: {
        timestamp: 1_735_689_600,
        event: 'update',
        'content-state': {
          phase: 'thinking',
          startedAt: '2026-12-03T00:00:00Z',
        },
        'attributes-type': 'BarbRunAttributes',
        attributes: { sessionKey: 'session-1', agentName: 'Barb' },
        alert: { title: 'Run updated', body: 'Working' },
        'stale-date': 1_735_689_900,
        'dismissal-date': 1_735_693_200,
      },
    });
  });

  it('hashes the lowercase token hex string with its leading zeros intact', async () => {
    await expect(tokenSha256('AB'.repeat(32))).resolves.toBe(
      '271a413bd339c5709fdceaec41f14f11e9fbfb5042d72d331c65f32b284cd09a',
    );
    await expect(tokenSha256(`00${'ab'.repeat(31)}`)).resolves.toBe(
      '42fbe0ada0493d784fe10713797d0309deb5b639df6e5e0ce5334848eb08d936',
    );
  });
});
