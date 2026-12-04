import packageJson from '../package.json';
import type { HealthResponse, RelayErrorResponse } from '../wire/v1';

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

async function route(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/health') {
    const response: HealthResponse = {
      ok: true,
      contract: ['v1'],
      version: VERSION,
    };
    return jsonResponse(response);
  }

  return new Response(null, { status: 404 });
}

export default {
  async fetch(request: Request, _env: WorkerEnvironment): Promise<Response> {
    const boundedRequest = await readBoundedRequest(request);
    if (boundedRequest === null) {
      return jsonResponse(badRequest(), 400);
    }
    return route(boundedRequest);
  },
};
