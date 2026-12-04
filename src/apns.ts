import type {
  ActivityRequest,
  ApnsResponse,
  SendRequest,
} from '../wire/v1';
import { buildApnsPayload } from '../wire/v1';

const MAX_APNS_PAYLOAD_BYTES = 4096;
const PROVIDER_JWT_CACHE_MS = 40 * 60 * 1000;
const APNS_TIMEOUT_MS = 10_000;

export interface ApnsEnvironment {
  APNS_TEAM_ID?: string;
  APNS_KEY_ID?: string;
  APNS_PRIVATE_KEY?: string;
}

export class ApnsPayloadTooLargeError extends Error {
  constructor() {
    super('APNs payload exceeds 4096 bytes');
    this.name = 'ApnsPayloadTooLargeError';
  }
}

export class ApnsUnavailableError extends Error {
  constructor() {
    super('APNs is unavailable');
    this.name = 'ApnsUnavailableError';
  }
}

interface CachedProviderJwt {
  teamId: string;
  keyId: string;
  issuedAtMs: number;
  token: string;
}

let cachedProviderJwt: CachedProviderJwt | undefined;

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function decodePrivateKey(value: string): ArrayBuffer {
  let decoded: Uint8Array;
  try {
    decoded = decodeBase64(value);
  } catch {
    throw new ApnsUnavailableError();
  }

  const decodedText = new TextDecoder().decode(decoded).trim();
  const pem = /-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/.exec(
    decodedText,
  );
  if (pem !== null) {
    try {
      return asArrayBuffer(decodeBase64(pem[1].replace(/\s/g, '')));
    } catch {
      throw new ApnsUnavailableError();
    }
  }

  return asArrayBuffer(decoded);
}

function base64Url(value: Uint8Array | string): string {
  const bytes =
    typeof value === 'string' ? new TextEncoder().encode(value) : value;
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function createProviderJwt(
  teamId: string,
  keyId: string,
  privateKey: string,
  nowMs: number,
): Promise<string> {
  try {
    const header = base64Url(JSON.stringify({ alg: 'ES256', kid: keyId }));
    const claims = base64Url(
      JSON.stringify({ iss: teamId, iat: Math.floor(nowMs / 1000) }),
    );
    const unsignedToken = `${header}.${claims}`;
    const signingKey = await globalThis.crypto.subtle.importKey(
      'pkcs8',
      decodePrivateKey(privateKey),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    );
    const signature = await globalThis.crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      signingKey,
      new TextEncoder().encode(unsignedToken),
    );
    return `${unsignedToken}.${base64Url(new Uint8Array(signature))}`;
  } catch (error) {
    if (error instanceof ApnsUnavailableError) throw error;
    throw new ApnsUnavailableError();
  }
}

async function providerJwt(env: ApnsEnvironment): Promise<string> {
  const teamId = env.APNS_TEAM_ID;
  const keyId = env.APNS_KEY_ID;
  const privateKey = env.APNS_PRIVATE_KEY;
  if (
    teamId === undefined ||
    teamId.length === 0 ||
    keyId === undefined ||
    keyId.length === 0 ||
    privateKey === undefined ||
    privateKey.length === 0
  ) {
    throw new ApnsUnavailableError();
  }

  const nowMs = Date.now();
  if (
    cachedProviderJwt !== undefined &&
    cachedProviderJwt.teamId === teamId &&
    cachedProviderJwt.keyId === keyId &&
    nowMs >= cachedProviderJwt.issuedAtMs &&
    nowMs - cachedProviderJwt.issuedAtMs < PROVIDER_JWT_CACHE_MS
  ) {
    return cachedProviderJwt.token;
  }

  const token = await createProviderJwt(teamId, keyId, privateKey, nowMs);
  cachedProviderJwt = { teamId, keyId, issuedAtMs: nowMs, token };
  return token;
}

function isActivityRequest(
  request: SendRequest | ActivityRequest,
): request is ActivityRequest {
  return 'event' in request;
}

function apnsUrl(request: SendRequest | ActivityRequest): string {
  const host =
    request.environment === 'sandbox'
      ? 'api.sandbox.push.apple.com'
      : 'api.push.apple.com';
  return `https://${host}/3/device/${request.token.toLowerCase()}`;
}

function apnsTopic(request: SendRequest | ActivityRequest): string {
  return isActivityRequest(request)
    ? `${request.topic}.push-type.liveactivity`
    : request.topic;
}

function apnsHeaders(
  request: SendRequest | ActivityRequest,
  jwt: string,
  nowSeconds: number,
): Headers {
  const activity = isActivityRequest(request);
  const silent = !activity && request.silent === true;
  const priority =
    activity &&
    (request.event === 'end' ||
      request.contentState.phase === 'waiting-approval')
      ? '10'
      : silent || activity
        ? '5'
        : '10';
  const headers = new Headers({
    authorization: `bearer ${jwt}`,
    'content-type': 'application/json',
    'apns-topic': apnsTopic(request),
    'apns-push-type': activity ? 'liveactivity' : silent ? 'background' : 'alert',
    'apns-priority': priority,
    'apns-expiration': activity ? '0' : String(nowSeconds + 3600),
  });

  if (!activity && request.collapseId !== undefined) {
    headers.set('apns-collapse-id', request.collapseId);
  }

  return headers;
}

async function readApnsResult(response: Response): Promise<ApnsResponse> {
  let reason: string | undefined;
  let responseBody: string;
  try {
    responseBody = await response.text();
  } catch {
    throw new ApnsUnavailableError();
  }

  if (responseBody.length > 0) {
    try {
      const body: unknown = JSON.parse(responseBody) as unknown;
      if (
        body !== null &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        typeof (body as Record<string, unknown>).reason === 'string'
      ) {
        reason = (body as { reason: string }).reason;
      }
    } catch {
      // APNs may return a non-JSON body; status and headers remain authoritative.
    }
  }

  const apnsId = response.headers.get('apns-id');
  const retryAfter = response.headers.get('retry-after');
  return {
    ok: response.status === 200,
    apnsStatus: response.status,
    ...(reason === undefined ? {} : { reason }),
    ...(apnsId === null ? {} : { apnsId }),
    ...(retryAfter === null ? {} : { retryAfter }),
  };
}

export async function pushToAPNs(
  request: SendRequest | ActivityRequest,
  env: ApnsEnvironment,
): Promise<ApnsResponse> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const payload = buildApnsPayload(request, nowSeconds);
  const body = JSON.stringify(payload);
  if (new TextEncoder().encode(body).byteLength > MAX_APNS_PAYLOAD_BYTES) {
    throw new ApnsPayloadTooLargeError();
  }

  const jwt = await providerJwt(env);
  let response: Response;
  try {
    response = await fetch(apnsUrl(request), {
      method: 'POST',
      headers: apnsHeaders(request, jwt, nowSeconds),
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(APNS_TIMEOUT_MS),
    });
  } catch {
    throw new ApnsUnavailableError();
  }

  return readApnsResult(response);
}
