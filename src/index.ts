import packageJson from '../package.json';
import type {
  ActivityRequest,
  Environment,
  HealthResponse,
  RegisterRequest,
  RelayErrorResponse,
  SendRequest,
  TargetKind,
} from '../wire/v1';
import {
  deriveSendKey,
  isAllowedTopic,
  isDeviceToken,
  verifySendKey,
} from './auth';
import {
  ApnsPayloadTooLargeError,
  ApnsUnavailableError,
  pushToAPNs,
} from './apns';
import {
  emitMetric,
  type AnalyticsEngineDataset,
} from './metrics';

export interface WorkerEnvironment {
  METRICS?: AnalyticsEngineDataset;
  RELAY_MASTER_SECRET?: string;
  RELAY_MASTER_SECRET_PREV?: string;
  RELAY_REGISTER_SECRET?: string;
  APNS_TEAM_ID?: string;
  APNS_KEY_ID?: string;
  APNS_PRIVATE_KEY?: string;
  APNS_ALLOWED_TOPICS?: string;
}

export const MAX_REQUEST_BODY_BYTES = 8 * 1024;
export const VERSION = packageJson.version;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function badRequest(): RelayErrorResponse {
  return { ok: false, error: 'bad_request' };
}

function unauthorized(): RelayErrorResponse {
  return { ok: false, error: 'unauthorized' };
}

function topicNotAllowed(): RelayErrorResponse {
  return { ok: false, error: 'topic_not_allowed' };
}

function invalidSendKey(): RelayErrorResponse {
  return { ok: false, error: 'invalid_send_key' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTargetKind(value: unknown): value is TargetKind {
  return value === 'alert' || value === 'liveactivity';
}

function isEnvironment(value: unknown): value is Environment {
  return value === 'sandbox' || value === 'production';
}

function isRegisterRequest(value: unknown): value is RegisterRequest {
  return (
    isRecord(value) &&
    isDeviceToken(value.token) &&
    isTargetKind(value.kind) &&
    isEnvironment(value.environment) &&
    typeof value.topic === 'string'
  );
}

async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

function hasRegisterAuthorization(
  request: Request,
  registerSecret: string,
): boolean {
  const authorization = request.headers.get('authorization');
  if (authorization === null) return false;

  const match = /^Bearer ([^\s]+)$/i.exec(authorization);
  return match !== null && match[1] === registerSecret;
}

async function register(
  request: Request,
  env: WorkerEnvironment,
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!isRegisterRequest(body)) return jsonResponse(badRequest(), 400);

  if (
    env.RELAY_REGISTER_SECRET !== undefined &&
    !hasRegisterAuthorization(request, env.RELAY_REGISTER_SECRET)
  ) {
    return jsonResponse(unauthorized(), 401);
  }

  if (!isAllowedTopic(body.topic, env.APNS_ALLOWED_TOPICS)) {
    return jsonResponse(topicNotAllowed(), 403);
  }
  if (
    env.RELAY_MASTER_SECRET === undefined ||
    env.RELAY_MASTER_SECRET.length === 0
  ) {
    return new Response(null, { status: 500 });
  }

  const sendKey = await deriveSendKey(
    env.RELAY_MASTER_SECRET,
    body.kind,
    body.environment,
    body.topic,
    body.token,
  );
  return jsonResponse({ ok: true, sendKey });
}

async function authenticateSendRequest(
  request: Request,
  env: WorkerEnvironment,
  kind: TargetKind,
): Promise<{ body: Record<string, unknown> } | Response> {
  const body = await readJsonBody(request);
  if (
    !isRecord(body) ||
    !isDeviceToken(body.token) ||
    !isEnvironment(body.environment) ||
    typeof body.topic !== 'string' ||
    typeof body.sendKey !== 'string'
  ) {
    return jsonResponse(badRequest(), 400);
  }

  if (!isAllowedTopic(body.topic, env.APNS_ALLOWED_TOPICS)) {
    return jsonResponse(topicNotAllowed(), 403);
  }

  const isAuthorized = await verifySendKey(
    {
      current: env.RELAY_MASTER_SECRET,
      previous: env.RELAY_MASTER_SECRET_PREV,
    },
    kind,
    body.environment,
    body.topic,
    body.token,
    body.sendKey,
  );
  if (!isAuthorized) return jsonResponse(invalidSendKey(), 403);

  return { body };
}

function isAlert(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.title === 'string' &&
    typeof value.body === 'string' &&
    (value.subtitle === undefined || typeof value.subtitle === 'string')
  );
}

function isPushData(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.v === 1 &&
    typeof value.type === 'string' &&
    typeof value.rid === 'string'
  );
}

function isSafeHeaderValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    // eslint-disable-next-line no-control-regex -- reject control characters in APNs header values
    !/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value) &&
    [...value].every((character) => character.charCodeAt(0) <= 0xff)
  );
}

function normalizeSendRequest(
  body: Record<string, unknown>,
): SendRequest | null {
  if (
    !isPushData(body.data) ||
    (body.alert !== undefined && !isAlert(body.alert)) ||
    (body.silent !== undefined && body.silent !== true) ||
    (body.silent === true && body.alert !== undefined) ||
    ![
      body.threadId,
      body.collapseId,
      body.interruptionLevel,
    ].every((field) => field === undefined || typeof field === 'string') ||
    (body.collapseId !== undefined && !isSafeHeaderValue(body.collapseId))
  ) {
    return null;
  }

  return {
    token: body.token as string,
    sendKey: body.sendKey as string,
    environment: body.environment as Environment,
    topic: body.topic as string,
    data: body.data as SendRequest['data'],
    ...(body.alert === undefined ? {} : { alert: body.alert as SendRequest['alert'] }),
    ...(body.threadId === undefined ? {} : { threadId: body.threadId as string }),
    ...(body.collapseId === undefined ? {} : { collapseId: body.collapseId as string }),
    ...(body.interruptionLevel === undefined
      ? {}
      : { interruptionLevel: body.interruptionLevel as string }),
    ...(body.silent === undefined ? {} : { silent: true }),
  };
}

function normalizeActivityRequest(
  body: Record<string, unknown>,
): ActivityRequest | null {
  if (
    (body.event !== 'start' && body.event !== 'update' && body.event !== 'end') ||
    !isRecord(body.contentState) ||
    (body.attributesType !== undefined &&
      typeof body.attributesType !== 'string') ||
    (body.attributes !== undefined && !isRecord(body.attributes)) ||
    (body.alert !== undefined && !isAlert(body.alert)) ||
    (body.staleDate !== undefined &&
      (typeof body.staleDate !== 'number' || !Number.isFinite(body.staleDate))) ||
    (body.dismissalDate !== undefined &&
      (typeof body.dismissalDate !== 'number' ||
        !Number.isFinite(body.dismissalDate)))
  ) {
    return null;
  }

  return {
    token: body.token as string,
    sendKey: body.sendKey as string,
    environment: body.environment as Environment,
    topic: body.topic as string,
    event: body.event,
    contentState: body.contentState,
    ...(body.attributesType === undefined
      ? {}
      : { attributesType: body.attributesType }),
    ...(body.attributes === undefined
      ? {}
      : { attributes: body.attributes }),
    ...(body.alert === undefined ? {} : { alert: body.alert as ActivityRequest['alert'] }),
    ...(body.staleDate === undefined ? {} : { staleDate: body.staleDate }),
    ...(body.dismissalDate === undefined
      ? {}
      : { dismissalDate: body.dismissalDate }),
  };
}

async function forwardToApns(
  request: SendRequest | ActivityRequest,
  env: WorkerEnvironment,
): Promise<Response> {
  try {
    return jsonResponse(await pushToAPNs(request, env));
  } catch (error) {
    if (error instanceof ApnsPayloadTooLargeError) {
      return jsonResponse({ ok: false, error: 'payload_too_large' }, 413);
    }
    if (error instanceof ApnsUnavailableError) {
      return jsonResponse({ ok: false, error: 'apns_unavailable' }, 502);
    }
    throw error;
  }
}

async function readBoundedRequest(request: Request): Promise<Request | null> {
  const declaredLength = request.headers.get('content-length');
  if (
    declaredLength !== null &&
    /^\d+$/.test(declaredLength) &&
    Number(declaredLength) > MAX_REQUEST_BODY_BYTES
  ) {
    await request.body?.cancel();
    return null;
  }

  if (request.body === null) return request;

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    size += value.byteLength;
    if (size > MAX_REQUEST_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const init: RequestInit = {
    method: request.method,
    headers: request.headers,
    redirect: request.redirect,
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = body;
  }

  return new Request(request.url, init);
}

async function route(
  request: Request,
  env: WorkerEnvironment,
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/health') {
    const response: HealthResponse = {
      ok: true,
      contract: ['v1'],
      version: VERSION,
    };
    return jsonResponse(response);
  }

  if (request.method === 'POST' && url.pathname === '/v1/register') {
    return register(request, env);
  }
  if (request.method === 'POST' && url.pathname === '/v1/send') {
    const authenticated = await authenticateSendRequest(request, env, 'alert');
    if (authenticated instanceof Response) return authenticated;
    const sendRequest = normalizeSendRequest(authenticated.body);
    if (sendRequest === null) return jsonResponse(badRequest(), 400);
    return forwardToApns(sendRequest, env);
  }
  if (request.method === 'POST' && url.pathname === '/v1/activity') {
    const authenticated = await authenticateSendRequest(
      request,
      env,
      'liveactivity',
    );
    if (authenticated instanceof Response) return authenticated;
    const activityRequest = normalizeActivityRequest(authenticated.body);
    if (activityRequest === null) return jsonResponse(badRequest(), 400);
    return forwardToApns(activityRequest, env);
  }

  return new Response(null, { status: 404 });
}

function metricRoute(request: Request): string {
  switch (new URL(request.url).pathname) {
    case '/health':
      return 'health';
    case '/v1/register':
      return 'register';
    case '/v1/send':
      return 'send';
    case '/v1/activity':
      return 'activity';
    default:
      return 'other';
  }
}

async function metricDimensions(
  request: Request,
  readBody: boolean,
): Promise<{
  route: string;
  kind: string;
  environment: string;
}> {
  const routeName = metricRoute(request);
  let body: unknown;
  if (readBody) {
    try {
      body = await request.clone().json();
    } catch {
      body = undefined;
    }
  }

  let kind = 'other';
  if (routeName === 'send') kind = 'alert';
  if (routeName === 'activity') kind = 'liveactivity';
  if (routeName === 'register' && isRecord(body)) {
    kind = typeof body.kind === 'string' ? body.kind : 'other';
  }

  return {
    route: routeName,
    kind,
    environment:
      isRecord(body) && typeof body.environment === 'string'
        ? body.environment
        : 'other',
  };
}

async function recordRequestMetric(
  dimensions: {
    route: string;
    kind: string;
    environment: string;
  },
  response: Response,
  env: WorkerEnvironment,
): Promise<void> {
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    body = undefined;
  }
  const responseBody = isRecord(body) ? body : {};
  const reason =
    typeof responseBody.reason === 'string'
      ? responseBody.reason
      : typeof responseBody.error === 'string'
        ? responseBody.error
        : undefined;

  emitMetric(
    {
      ...dimensions,
      httpStatus: response.status,
      apnsStatus:
        typeof responseBody.apnsStatus === 'number'
          ? responseBody.apnsStatus
          : undefined,
      reason,
    },
    env.METRICS,
  );
}

export default {
  async fetch(request: Request, env: WorkerEnvironment): Promise<Response> {
    let boundedRequest: Request | null;
    try {
      boundedRequest = await readBoundedRequest(request);
    } catch (error) {
      const dimensions = await metricDimensions(request, false);
      emitMetric(
        {
          ...dimensions,
          httpStatus: 500,
        },
        env.METRICS,
      );
      throw error;
    }

    const metricRequest = boundedRequest ?? request;
    const dimensions = await metricDimensions(
      metricRequest,
      boundedRequest !== null,
    );
    let response: Response;
    try {
      response =
        boundedRequest === null
          ? jsonResponse(badRequest(), 400)
          : await route(boundedRequest, env);
    } catch (error) {
      emitMetric(
        {
          ...dimensions,
          httpStatus: 500,
        },
        env.METRICS,
      );
      throw error;
    }

    try {
      await recordRequestMetric(dimensions, response, env);
    } catch {
      // Request accounting is best effort and must not affect the relay.
    }
    return response;
  },
};
