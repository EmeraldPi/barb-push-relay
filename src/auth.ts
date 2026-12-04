import type { Environment, TargetKind } from '../wire/v1';

const DEVICE_TOKEN_PATTERN = /^[0-9a-f]{64,200}$/i;
const SEND_KEY_PATTERN = /^[0-9a-f]{64}$/;
const UNCONFIGURED_SECRET = '\0'; // Valid dummy key; its MAC is never accepted.

export interface SendKeySecrets {
  current?: string;
  previous?: string;
}

export function isDeviceToken(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_TOKEN_PATTERN.test(value);
}

export function isAllowedTopic(
  topic: unknown,
  configuredTopics: string | undefined,
): topic is string {
  if (
    typeof topic !== 'string' ||
    topic.length === 0 ||
    configuredTopics === undefined
  ) {
    return false;
  }

  return configuredTopics
    .split(',')
    .some((configuredTopic) => {
      const normalizedTopic = configuredTopic.trim();
      return normalizedTopic.length > 0 && normalizedTopic === topic;
    });
}

export async function deriveSendKey(
  secret: string,
  kind: TargetKind,
  environment: Environment,
  topic: string,
  token: string,
): Promise<string> {
  const message = `v1|${kind}|${environment}|${topic}|${token.toLowerCase()}`;
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await globalThis.crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(message),
  );

  return Array.from(new Uint8Array(signature), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

function constantTimeMacEqual(expectedHex: string, candidateHex: string): boolean {
  const expected = new Uint8Array(32);
  const candidate = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) {
    expected[index] = Number.parseInt(
      expectedHex.slice(index * 2, index * 2 + 2),
      16,
    );
  }

  const candidateIsValid = SEND_KEY_PATTERN.test(candidateHex);
  if (candidateIsValid) {
    for (let index = 0; index < 32; index += 1) {
      candidate[index] = Number.parseInt(
        candidateHex.slice(index * 2, index * 2 + 2),
        16,
      );
    }
  }

  let difference = candidateIsValid ? 0 : 1;
  for (let index = 0; index < 32; index += 1) {
    difference |= expected[index] ^ candidate[index];
  }
  return difference === 0;
}

export async function verifySendKey(
  secrets: SendKeySecrets,
  kind: TargetKind,
  environment: Environment,
  topic: string,
  token: string,
  candidate: string,
): Promise<boolean> {
  const currentConfigured =
    secrets.current !== undefined && secrets.current.length > 0;
  const previousConfigured =
    secrets.previous !== undefined && secrets.previous.length > 0;
  const [currentKey, previousKey] = await Promise.all([
    deriveSendKey(
      currentConfigured ? secrets.current! : UNCONFIGURED_SECRET,
      kind,
      environment,
      topic,
      token,
    ),
    deriveSendKey(
      previousConfigured ? secrets.previous! : UNCONFIGURED_SECRET,
      kind,
      environment,
      topic,
      token,
    ),
  ]);
  const matchesCurrent = constantTimeMacEqual(currentKey, candidate);
  const matchesPrevious = constantTimeMacEqual(previousKey, candidate);

  const currentAccepted = Number(currentConfigured && matchesCurrent);
  const previousAccepted = Number(previousConfigured && matchesPrevious);
  return (currentAccepted | previousAccepted) === 1;
}
