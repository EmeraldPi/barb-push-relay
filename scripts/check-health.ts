import { readFile } from 'node:fs/promises';
import {
  evaluateHealthRows,
  shouldAlertForConsecutiveProbeFailures,
  type HealthMetricRow,
} from '../src/metrics';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseRows(value: unknown): HealthMetricRow[] {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new Error('Analytics Engine response did not contain rows.');
  }

  return value.data.map((row: unknown) => {
    if (!isRecord(row)) {
      throw new Error('Analytics Engine returned a malformed row.');
    }
    return {
      route: row.route,
      kind: row.kind,
      environment: row.environment,
      httpStatus: row.httpStatus,
      apnsStatus: row.apnsStatus,
      reason: row.reason,
      requests: row.requests,
    };
  });
}

const [analyticsPath, currentProbe, previousProbe = 'unknown'] =
  process.argv.slice(2);
if (analyticsPath === undefined) {
  throw new Error('Analytics response file is required.');
}
if (currentProbe !== 'passed' && currentProbe !== 'failed') {
  throw new Error('Current health probe result is missing or invalid.');
}
if (
  previousProbe !== 'passed' &&
  previousProbe !== 'failed' &&
  previousProbe !== 'unknown'
) {
  throw new Error('Previous health probe result is invalid.');
}

const response = JSON.parse(await readFile(analyticsPath, 'utf8')) as unknown;
const result = evaluateHealthRows(parseRows(response));
const alerts = [...result.alerts];
if (shouldAlertForConsecutiveProbeFailures(currentProbe, previousProbe)) {
  alerts.push('health-probe-consecutive-failure');
}

if (alerts.length > 0) {
  console.error(`Health alert(s): ${alerts.join(', ')}`);
  console.error(
    `Send requests in window: ${result.sends}; failed sends: ${result.failedSends}.`,
  );
  process.exitCode = 1;
} else {
  console.log(`Health checks passed; send requests in window: ${result.sends}.`);
}
