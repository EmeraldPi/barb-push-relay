import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { WorkerEnvironment } from '../src/index';
import {
  emitMetric,
  evaluateHealthRows,
  shouldAlertForConsecutiveProbeFailures,
} from '../src/metrics';
import { APNS_FIXTURE_BINDINGS } from './apns-fixture';

const token = 'ab'.repeat(32);
const sendKey =
  '94bc689e38d088c3d0f4f7c7e328ebb0fffd2be73dbc882189d9257c25b73f80';
const futureReason = 'FutureProviderFailure';

interface DataPoint {
  indexes: string[];
  blobs: string[];
  doubles: number[];
}

function createAnalyticsDataset() {
  const points: DataPoint[] = [];
  return {
    points,
    writeDataPoint(point: DataPoint) {
      points.push(point);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('request metrics', () => {
  it('maps an unknown APNs reason to other without changing the client response or emitting extra fields', async () => {
    const metrics = createAnalyticsDataset();
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ reason: futureReason }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    );

    const response = await worker.fetch(
      new Request('https://relay.test/v1/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token,
          sendKey,
          environment: 'production',
          topic: 'com.emeraldpi.barb',
          alert: { title: 'Private title', body: 'Private body' },
          data: { v: 1, type: 'test', rid: 'private-request-id' },
        }),
      }),
      {
        ...APNS_FIXTURE_BINDINGS,
        METRICS: metrics,
      } as WorkerEnvironment & { METRICS: typeof metrics },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: false,
      apnsStatus: 400,
      reason: futureReason,
    });
    expect(metrics.points).toEqual([
      {
        indexes: ['send'],
        blobs: ['alert', 'production', 'other'],
        doubles: [200, 400],
      },
    ]);
    expect(Object.keys(metrics.points[0]).sort()).toEqual([
      'blobs',
      'doubles',
      'indexes',
    ]);
    expect(JSON.stringify(metrics.points[0])).not.toMatch(
      /private|com\.emeraldpi|ab{4}|94bc689e/i,
    );
  });
});

describe('metric field bounds', () => {
  it('uses only enumerated routes, kinds, environments, reasons, and HTTP statuses', () => {
    const metrics = createAnalyticsDataset();
    const allowedRoutes = ['health', 'register', 'send', 'activity'];

    for (const route of allowedRoutes) {
      emitMetric(
        {
          route,
          kind: 'alert',
          environment: 'production',
          httpStatus: 100,
          apnsStatus: 599,
          reason: 'BadDeviceToken',
        },
        metrics,
      );
    }
    emitMetric(
      {
        route: `/v1/send?token=${token}`,
        kind: 'future-kind',
        environment: 'staging',
        httpStatus: 99,
        apnsStatus: 600,
        reason: futureReason,
        token,
        topic: 'private.topic',
        requestBody: 'private body',
      },
      metrics,
    );

    expect(metrics.points.slice(0, 4).map((point) => point.indexes[0])).toEqual(
      allowedRoutes,
    );
    expect(metrics.points.slice(0, 4).every((point) =>
      point.blobs[2] === 'BadDeviceToken',
    )).toBe(true);
    expect(metrics.points[4]).toEqual({
      indexes: ['other'],
      blobs: ['other', 'other', 'other'],
      doubles: [0, 0],
    });
  });

  it('preserves every specified reason and relay error code', () => {
    const metrics = createAnalyticsDataset();
    const allowedReasons = [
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
    ];

    for (const reason of allowedReasons) {
      emitMetric(
        {
          route: 'send',
          kind: 'alert',
          environment: 'production',
          httpStatus: 200,
          apnsStatus: 400,
          reason,
        },
        metrics,
      );
    }

    expect(metrics.points.map((point) => point.blobs[2])).toEqual(
      allowedReasons,
    );
  });
});

describe('health alert thresholds', () => {
  it('does not alert at exactly 5% failures when at least 20 sends are present', () => {
    const result = evaluateHealthRows([
      {
        route: 'send',
        kind: 'alert',
        environment: 'production',
        httpStatus: 200,
        apnsStatus: 0,
        reason: 'other',
        requests: 19,
      },
      {
        route: 'activity',
        kind: 'liveactivity',
        environment: 'production',
        httpStatus: 200,
        apnsStatus: 503,
        reason: 'ServiceUnavailable',
        requests: 1,
      },
    ]);

    expect(result.sends).toBe(20);
    expect(result.failedSends).toBe(1);
    expect(result.alerts).not.toContain('send-failure-rate');
  });

  it('alerts only above 5% and only after the 20-send minimum', () => {
    const overThreshold = evaluateHealthRows([
      {
        route: 'send',
        kind: 'alert',
        environment: 'production',
        httpStatus: 200,
        apnsStatus: 503,
        reason: 'ServiceUnavailable',
        requests: 2,
      },
      {
        route: 'send',
        kind: 'alert',
        environment: 'production',
        httpStatus: 200,
        apnsStatus: 0,
        reason: 'other',
        requests: 18,
      },
    ]);
    const underMinimum = evaluateHealthRows([
      {
        route: 'send',
        kind: 'alert',
        environment: 'production',
        httpStatus: 502,
        apnsStatus: 0,
        reason: 'apns_unavailable',
        requests: 2,
      },
      {
        route: 'send',
        kind: 'alert',
        environment: 'production',
        httpStatus: 200,
        apnsStatus: 0,
        reason: 'other',
        requests: 17,
      },
    ]);

    expect(overThreshold.alerts).toContain('send-failure-rate');
    expect(overThreshold.failedSends).toBe(2);
    expect(underMinimum.sends).toBe(19);
    expect(underMinimum.alerts).not.toContain('send-failure-rate');
  });

  it('alerts on each provider-auth, topic, and update-frequency reason', () => {
    const reasons = [
      'ExpiredProviderToken',
      'InvalidProviderToken',
      'MissingProviderToken',
      'TopicDisallowed',
      'TooManyProviderTokenUpdates',
    ];
    const result = evaluateHealthRows(
      reasons.map((reason) => ({
        route: 'send',
        kind: 'alert',
        environment: 'production',
        httpStatus: 200,
        apnsStatus: 403,
        reason,
        requests: 1,
      })),
    );

    expect(result.alerts).toEqual(reasons.map((reason) => `provider:${reason}`));
  });

  it('requires two consecutive failed health probes and treats missing history as unknown', () => {
    expect(shouldAlertForConsecutiveProbeFailures('failed', 'unknown')).toBe(false);
    expect(shouldAlertForConsecutiveProbeFailures('failed', undefined)).toBe(false);
    expect(shouldAlertForConsecutiveProbeFailures('failed', 'passed')).toBe(false);
    expect(shouldAlertForConsecutiveProbeFailures('failed', 'failed')).toBe(true);
    expect(shouldAlertForConsecutiveProbeFailures('passed', 'failed')).toBe(false);
  });
});
