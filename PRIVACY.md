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
| Wrangler Workers observability setting | 2026-12-07 | Local `wrangler.toml` sets `observability.enabled = false`; the live production Worker inventory also reports `observability.enabled=false`. Detailed live subsettings are recorded below. |
| Analytics Engine fields and retention | 2026-12-07 | The deployed production version's `METRICS` binding targets `barb_push_relay`; source emits only the six bounded fields above. [Cloudflare documents three-month Analytics Engine retention](https://developers.cloudflare.com/analytics/analytics-engine/limits/); the Worker version/config API does not expose an account-specific retention value, so that documented period is not an observed account setting. |
| `console.*` in source and deployed bundle | 2026-12-07 | Deploy run [47903375056](https://github.com/EmeraldPi/barb-push-relay/actions/runs/47903375056) passed CI lint; inspection of the deployed production `index.js` bundle (25,019 bytes) found zero `console.*` calls. |
| Production Worker and hostname mapping | 2026-12-07 | Cloudflare inventory shows production Worker `barb-push-relay` with enabled domain mapping `push.getbarb.app` → `barb-push-relay` (`production`) in the active `getbarb.app` zone. `GET https://push.getbarb.app/health` returned HTTP 200 with `{"ok":true,"contract":["v1"],"version":"0.1.0"}`. The system resolver returned NXDOMAIN, while public resolvers 1.1.1.1 and 8.8.8.8 returned Cloudflare A records; the probe used `curl --resolve` to Cloudflare address `104.21.66.129`. Account/zone IDs and unrelated hostnames are omitted. [Worker scripts](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/) · [Worker domains](https://developers.cloudflare.com/api/resources/workers/subresources/domains/) · [Worker routes](https://developers.cloudflare.com/api/resources/workers/subresources/routes/). |
| Deployed Workers Logs / tracing | 2026-12-07 | Live production Worker inventory reports `observability.enabled=false`, `head_sampling_rate=1`, `redact_query_string=false`; `logs.enabled=false`, `logs.head_sampling_rate=1`, `logs.invocation_logs=true`, `logs.persist=true`, `logs.destinations=[]`; and `traces.enabled=false`, `traces.head_sampling_rate=1`, `traces.persist=true`, `traces.destinations=[]`. The `persist=true` fields are configuration values; with logs and traces disabled, they do not establish that data is generated or persisted. The legacy script-settings GET returned `observability=null`, so detailed values above come from Worker inventory. [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) · [Worker script settings API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/settings/methods/get/). |
| Cloudflare Logpush jobs and destinations | 2026-12-07 | Production Worker inventory reports `logpush=false`. After the owner reports correcting the token grants, this session independently re-read the account-level `GET /accounts/{account_id}/logpush/jobs`: HTTP 200, `result=[]` (zero jobs); and `GET /zones/{zone_id}/logpush/jobs` for all four account zones (`10122019.xyz`, `emeraldpi.pw`, `getbarb.app`, `margaritamegan.com`): HTTP 200 and `result=[]` (zero jobs for each). Thus the account and zone inventories show no Logpush jobs or destinations at the time checked. The earlier 403 reads are superseded. [Workers Logpush](https://developers.cloudflare.com/workers/observability/logs/logpush/) · [Logpush jobs API](https://developers.cloudflare.com/api/resources/logpush/subresources/jobs/methods/list/) · [API token permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/). |
| Tail Worker attachments | 2026-12-07 | Production Worker inventory reports `tail_consumers=[]`; the Tail Workers list endpoint returned an empty list. The legacy script-settings GET returned `tail_consumers=null`. [Tail Workers](https://developers.cloudflare.com/workers/observability/logs/tail-workers/) · [Worker script settings API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/settings/methods/get/). |
| Cloudflare request-metadata retention (IP, URL, headers) | 2026-12-07 | The legacy Logpull retention setting is a boolean flag, not a duration. Cloudflare's current API reference accepts Bearer API tokens and says the GET requires `Logs Read` or `Observability Read/Write`. **Owner-reported after verification with a Cloudflare AI agent:** the token has `Logs Read` + `Logs Edit` and `Zone Observability Read` + `Zone Observability Edit` for `getbarb.app`, yet the retention-flag GET still returns HTTP 401/API `10000` (`Unauthorized`). The owner reports this is a genuine Cloudflare endpoint fault, not a missing permission, and that the same token at the same time returned HTTP 200 from Logpush jobs. Treat the flag as **unverifiable from API**, not as API-confirmed disabled. It governs the legacy `/logs/received` Logpull path, which is superseded here by healthy, empty Logpush. Owner recommendation: record **“unverifiable from API, no retention present, Logpush path healthy”** and report the docs-versus-API mismatch to Cloudflare. Cloudflare documents Logpull retention as disabled by default and, when enabled, a query window of at least 3 days and up to 7 days; these are platform defaults, **not observed settings for this account**. [Enabling Logpull retention](https://developers.cloudflare.com/logs/logpull/enabling-log-retention/) · [Logpull retention API](https://developers.cloudflare.com/api/resources/logs/subresources/control/subresources/retention/methods/get/). |
| Cloudflare Log Explorer datasets and retention | 2026-12-07 | **Owner-reported after verification with a Cloudflare AI agent:** Log Explorer datasets require a paid account, and this account does not have the required paid plan; therefore no Log Explorer datasets can exist here. This explains the prior zone-level dataset-list HTTP 400/API `400` (`missing entitlement`) responses. The earlier account-level dataset query returned HTTP 403/API `10000` and did not produce an inventory; the owner's plan confirmation resolves the entitlement question, not that API response. No Log Explorer dataset retention is present under the current plan. Cloudflare documents 30 days for enabled HTTP Requests datasets and at least 31 days for sampled HTTP-request analytics, but these are platform periods, **not observed settings for this account**. [Datasets](https://developers.cloudflare.com/observability/logs/datasets/) · [Manage datasets](https://developers.cloudflare.com/observability/logs/log-explorer/manage-datasets/) · [Log Explorer datasets API](https://developers.cloudflare.com/api/resources/logs/subresources/log_explorer/subresources/datasets/methods/list/). |
| Dashboard Observability visibility | 2026-12-07 | Owner reports the account's Dashboard → Observability page showed only the Overview, Queries, Traces, Issues, Usage, and Destinations tabs, with no Logs or dataset view. The dashboard offers no log visibility, so this observation is not evidence that logs or datasets are absent and cannot settle the retention question either way. |
| Payload/token retention by platform features | 2026-12-07 | The relay source has no persistent request store and emits only the bounded Analytics Engine fields above. Live production settings show Worker Logs and traces disabled, no Tail consumers, and Worker Logpush disabled. Independent account/zone Logpush reads returned empty job lists; the owner reports that no Logs Explorer datasets can exist because the account lacks the required paid plan. The legacy Logpull flag remains unverifiable due to the owner-reported Cloudflare endpoint fault; the owner assesses that no retention is present and the Logpush path is healthy. Do not state that the retention flag was observed disabled. |

**Production privacy gate: PASSES WITH CLOUDFLARE LOGPULL ENDPOINT CAVEAT (2026-12-07).**
The stable-tag production deployment, active hostname mapping, and `/health`
response are verified. Production Worker Logs and traces are disabled; there
are no Tail consumers, Worker Logpush is disabled, and independent account +
four-zone Logpush reads returned HTTP 200 with empty job lists. The owner
reports the account lacks the paid plan required for Log Explorer datasets, so
none can exist here. The remaining Logpull retention flag cannot be verified
through its API: despite documented and owner-confirmed sufficient token grants,
Cloudflare returns HTTP 401 due to an owner-reported endpoint fault. Because the
flag controls the legacy Logpull path, superseded by the healthy and empty
Logpush path, the owner recommends the assessment **“unverifiable from API, no
retention present, Logpush path healthy.”** The gate passes on that owner-
supplied assessment, with the flag's API-verification caveat; this is not a
claim that the flag was observed disabled or that no data is collected. The
owner should report the docs-versus-API mismatch to Cloudflare.
