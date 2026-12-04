# Relay privacy and logging gate

## Data in transit

To authenticate and forward a push, the Worker processes an APNs device
token, a derived send key, the notification topic and environment, and the
push body or Live Activity state. It forwards the APNs request to Apple. The
Worker code has no persistent request store. Its Analytics Engine writer emits
one bounded datapoint per request:

| Metric field | Stored representation | Allowed values |
| --- | --- | --- |
| `route` | Analytics Engine `index1` | `health`, `register`, `send`, `activity`, `other` |
| `kind` | `blob1` | `alert`, `liveactivity`, `other` |
| `environment` | `blob2` | `sandbox`, `production`, `other` |
| `reason` | `blob3` | `BadDeviceToken`, `DeviceTokenNotForTopic`, `Unregistered`, `PayloadTooLarge`, `TooManyRequests`, `ExpiredProviderToken`, `InvalidProviderToken`, `MissingProviderToken`, `TopicDisallowed`, `TooManyProviderTokenUpdates`, `InternalServerError`, `ServiceUnavailable`; relay codes `bad_request`, `unauthorized`, `invalid_send_key`, `topic_not_allowed`, `payload_too_large`, `rate_limited`, `apns_unavailable`; otherwise `other` |
| `httpStatus` | `double1` | Integer HTTP status 100–599; `0` means unavailable |
| `apnsStatus` | `double2` | Integer APNs status 100–599; `0` means unavailable |

No topic, token, send key, IP address, request body, request identifier, APNs
identifier, or arbitrary APNs reason is included in a datapoint. An unknown
reason is returned to the client unchanged but is recorded as `other`. The
code and automated tests verify the field allowlist; actual account-level
retention and configuration remain a separate launch gate.

## Pre-launch logging and retention checklist

The entries below distinguish repository checks from Cloudflare account checks.
Do not treat a pending account check as evidence that platform logging is off.

| Check | Date checked | Evidence / status |
| --- | --- | --- |
| Wrangler Workers observability setting | 2026-12-03 | `wrangler.toml` sets `observability.enabled = false`; deployed Worker/account settings still require owner verification. |
| Analytics Engine fields | 2026-12-03 | Source maps only the six fields above; deployed dataset and its retention/settings require owner verification. |
| `console.*` in source and Wrangler dry-run bundle | 2026-12-03 | `npm run lint` passed with `no-console:error` for `src/`; the staging Wrangler dry-run bundle contained no `console.*`. Inspect the deployed production bundle during release verification. |
| Cloudflare Logpush jobs and Tail Workers | Pending owner check | No Cloudflare account was inspected as part of this code change. Record the date and evidence after checking. |
| Cloudflare request-metadata retention (IP, URL, headers) | Pending owner check | Check current Cloudflare documentation and this zone/Worker's account settings; record the applicable retention. |
| Payload/token retention by platform features | Pending owner check | Confirm the configured features do not retain request bodies or tokens beyond request processing. |

**Stop condition:** production deployment and any “Data Not Collected” claim are
blocked until the dated account checks above are complete. If any setting or
platform feature retains request payloads or tokens beyond request processing,
stop and bring the evidence to the owner before launch.
