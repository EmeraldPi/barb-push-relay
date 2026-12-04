export interface AnalyticsEngineDataPoint {
  indexes: string[];
  blobs: string[];
  doubles: number[];
}

export interface AnalyticsEngineDataset {
  writeDataPoint(dataPoint: AnalyticsEngineDataPoint): void;
}

export interface MetricInput {
  route: string;
  kind: string;
  environment: string;
  httpStatus: number;
  apnsStatus?: number;
  reason?: string;
  [field: string]: unknown;
}

const ROUTES = new Set(['health', 'register', 'send', 'activity', 'other']);
const KINDS = new Set(['alert', 'liveactivity', 'other']);
const ENVIRONMENTS = new Set(['sandbox', 'production', 'other']);
const REASONS = new Set([
  'BadDeviceToken',
  'DeviceTokenNotForTopic',
  'Unregistered',
  'PayloadTooLarge',
  'TooManyRequests',
  'ExpiredProviderToken',
  'InvalidProviderToken',
  'MissingProviderToken',
  'TopicDisallowed',
  'TooManyProviderTokenUpdates',
  'InternalServerError',
  'ServiceUnavailable',
  'bad_request',
  'unauthorized',
  'invalid_send_key',
  'topic_not_allowed',
  'payload_too_large',
  'rate_limited',
  'apns_unavailable',
]);

function allowlisted(value: unknown, values: ReadonlySet<string>): string {
  return typeof value === 'string' && values.has(value) ? value : 'other';
}

function boundedStatus(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
    ? value
    : 0;
}

export function emitMetric(
  metric: MetricInput,
  dataset?: AnalyticsEngineDataset,
): void {
  if (dataset === undefined) return;

  try {
    dataset.writeDataPoint({
      indexes: [allowlisted(metric.route, ROUTES)],
      blobs: [
        allowlisted(metric.kind, KINDS),
        allowlisted(metric.environment, ENVIRONMENTS),
        allowlisted(metric.reason, REASONS),
      ],
      doubles: [
        boundedStatus(metric.httpStatus),
        boundedStatus(metric.apnsStatus),
      ],
    });
  } catch {
    // A metrics write must never change the relay's response to its caller.
  }
}

export interface HealthMetricRow {
  route: unknown;
  kind: unknown;
  environment: unknown;
  httpStatus: unknown;
  apnsStatus: unknown;
  reason: unknown;
  requests: unknown;
}

export interface HealthEvaluation {
  alerts: string[];
  sends: number;
  failedSends: number;
}

const PROVIDER_ALERT_REASONS = new Set([
  'ExpiredProviderToken',
  'InvalidProviderToken',
  'MissingProviderToken',
  'TopicDisallowed',
  'TooManyProviderTokenUpdates',
]);

function countValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

export function evaluateHealthRows(
  rows: readonly HealthMetricRow[],
): HealthEvaluation {
  const alerts = new Set<string>();
  let sends = 0;
  let failedSends = 0;

  for (const row of rows) {
    const requests = countValue(row.requests);
    if (
      requests > 0 &&
      typeof row.reason === 'string' &&
      PROVIDER_ALERT_REASONS.has(row.reason)
    ) {
      alerts.add(`provider:${row.reason}`);
    }

    if (row.route !== 'send' && row.route !== 'activity') continue;

    sends += requests;
    if (
      (typeof row.apnsStatus === 'number' &&
        row.apnsStatus >= 500 &&
        row.apnsStatus <= 599) ||
      row.httpStatus === 502
    ) {
      failedSends += requests;
    }
  }

  if (sends >= 20 && failedSends / sends > 0.05) {
    alerts.add('send-failure-rate');
  }

  return {
    alerts: [...alerts],
    sends,
    failedSends,
  };
}

export function shouldAlertForConsecutiveProbeFailures(
  current: unknown,
  previous: unknown,
): boolean {
  return current === 'failed' && previous === 'failed';
}
