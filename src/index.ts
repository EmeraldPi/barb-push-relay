import packageJson from '../package.json';
import type {
  Environment,
  HealthResponse,
  RegisterRequest,
  RelayErrorResponse,
  TargetKind,
} from '../wire/v1';
import {
  deriveSendKey,
  isAllowedTopic,
  isDeviceToken,
  verifySendKey,
} from './auth';

export interface WorkerEnvironment {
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
): Promise<Response | null> {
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

  return null;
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
    const authError = await authenticateSendRequest(request, env, 'alert');
    if (authError !== null) return authError;
  }
  if (request.method === 'POST' && url.pathname === '/v1/activity') {
    const authError = await authenticateSendRequest(
      request,
      env,
      'liveactivity',
    );
    if (authError !== null) return authError;
  }

  return new Response(null, { status: 404 });
}

export default {
  async fetch(request: Request, env: WorkerEnvironment): Promise<Response> {
    const boundedRequest = await readBoundedRequest(request);
    if (boundedRequest === null) {
      return jsonResponse(badRequest(), 400);
    }
    return route(boundedRequest, env);
  },
};
