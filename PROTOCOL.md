# Barb Push Relay wire contract v1

This document, `wire/v1.ts`, and `wire/fixtures/v1/` are the source of truth
for the relay ↔ plugin contract. Changes within v1 are additive and optional:
the relay ignores unknown request fields and must not remove or retype a
field, or change an error code's meaning. Published fixtures are append-only;
replace an incorrect fixture with a new one and mark the old fixture's
`supersededBy` field, while continuing to replay both.

## Routes

### `GET /health`

Returns HTTP 200 JSON:

```json
{ "ok": true, "contract": ["v1"], "version": "0.1.0" }
```

`version` identifies the relay build. The `contract` array lists supported
wire contracts.

### `POST /v1/register`

Request:

```json
{
  "token": "lowercase-or-uppercase-hex-device-token",
  "kind": "alert",
  "environment": "production",
  "topic": "com.emeraldpi.barb"
}
```

`kind` is `alert` or `liveactivity`; `environment` is `sandbox` or
`production`. If `RELAY_REGISTER_SECRET` is configured, the request also
requires `Authorization: Bearer <secret>`. Success is HTTP 200
`{ "ok": true, "sendKey": "<hex>" }`.

`token` must be 64–200 hexadecimal characters (either case). `topic` must
exactly match one entry in the comma-separated `APNS_ALLOWED_TOPICS` binding;
entries are trimmed but are otherwise case-sensitive. Malformed JSON or
parameters return 400 `bad_request`, a missing or incorrect configured bearer
secret returns 401 `unauthorized`, and a topic outside the allowlist returns
403 `topic_not_allowed`. If the required current master secret is unset, the
relay returns an empty 500 response and does not issue a key.

### `POST /v1/send`

Request fields:

```ts
{
  token: string;
  sendKey: string;
  environment: "sandbox" | "production";
  topic: string;
  alert?: { title: string; subtitle?: string; body: string };
  data: PushData;
  threadId?: string;
  collapseId?: string;
  interruptionLevel?: string;
  silent?: true;
}
```

`data` may be the full event payload or the minimal `{v, type, rid}`. For an
alert, the APNs JSON has `aps.alert`, `sound: "default"`, and optional
`thread-id` / `interruption-level`; custom `data` fields are at the JSON
top level. A silent request has `aps: {"content-available": 1}` and no alert.
`collapseId` is an APNs request header only and is never included in the JSON
payload; values that cannot be represented as an HTTP header return 400
`bad_request`. Token, send key, environment, and topic are
transport/authentication fields and are never included in the APNs payload.

`PushData` event shapes:

```ts
{ v: 1; type: "reply"; rid: string; sessionKey?: string; agentId?: string }
{ v: 1; type: "approval"; rid: string; sessionKey?: string; approvalId?: string }
{ v: 1; type: "pairing"; rid: string; requestId?: string }
{ v: 1; type: "test"; rid: string }
```

The event-specific fields may be omitted when sending the minimal `{v, type,
rid}` payload.

### `POST /v1/activity`

Request fields:

```ts
{
  token: string;
  sendKey: string;
  environment: "sandbox" | "production";
  topic: string;
  event: "start" | "update" | "end";
  contentState: Record<string, unknown>;
  attributesType?: string;
  attributes?: Record<string, unknown>;
  alert?: { title: string; subtitle?: string; body: string };
  staleDate?: number;
  dismissalDate?: number;
}
```

The APNs JSON contains `aps.timestamp` (seconds supplied by the caller),
`aps.event`, and `aps["content-state"]`; provided attributes, alert,
`staleDate`, and `dismissalDate` map to `attributes-type`, `attributes`,
`alert`, `stale-date`, and `dismissal-date`. Absent optional fields are
omitted.

For both send and activity requests, the relay serializes the shared
`buildApnsPayload` result once and forwards those JSON bytes to APNs. The
UTF-8-encoded APNs JSON must be at most 4096 bytes. A larger payload returns
HTTP 413 `{ "ok": false, "error": "payload_too_large" }` without contacting
APNs; exactly 4096 bytes is accepted.

APNs forwarding uses the sandbox or production endpoint selected by
`environment`. Non-activity sends use expiration `now + 1 hour`. Alert
requests use `apns-push-type: alert` and priority 10. Silent requests use
`background`, priority 5, `content-available: 1`, and no alert. Activities
use `apns-push-type: liveactivity`, topic
`<topic>.push-type.liveactivity`, and expiration 0; priority is 5 except an
`end` or `contentState.phase == "waiting-approval"` request, which uses 10.
Provider JWTs are cached per isolate and refreshed after 40 minutes.

## Authentication and responses

The send key is the lowercase-hex HMAC-SHA256 of this UTF-8 message, keyed by
`RELAY_MASTER_SECRET`:

```text
v1|<kind>|<environment>|<topic>|<lowercase(token)>
```

During master-secret rotation, keys derived from
`RELAY_MASTER_SECRET_PREV` are also accepted when authenticating send/activity
requests, but registration always derives and returns a key from the current
`RELAY_MASTER_SECRET`; the PREV key is never minted by `/v1/register`.
Send/activity requests with a well-formed but incorrect key return 403
`invalid_send_key` before any APNs request. The token must match
`^[0-9a-f]{64,200}$` case-insensitively, and `topic` must exactly match an
entry in `APNS_ALLOWED_TOPICS`.

For token `"AB"` repeated 32 times, kind `alert`, environment `production`,
and topic `com.emeraldpi.barb`, the synthetic fixture keys are:

```text
fixture-current: 94bc689e38d088c3d0f4f7c7e328ebb0fffd2be73dbc882189d9257c25b73f80
fixture-prev:    11629ed498e6e6c51decc64799c5df52f9a778004c9364506f5cd08ae592ae42
```

The token hash shared with plugin status is SHA-256 over the UTF-8 bytes of
the **lowercase hexadecimal string**, not decoded token bytes; leading zeroes
are retained. Shared vector:

```text
token: "AB" repeated 32 times
sha256: 271a413bd339c5709fdceaec41f14f11e9fbfb5042d72d331c65f32b284cd09a
```

Relay-side errors use `{ "ok": false, "error": ... }`:

| Error | HTTP |
| --- | ---: |
| `bad_request` | 400 |
| `unauthorized` | 401 |
| `invalid_send_key` | 403 |
| `topic_not_allowed` | 403 |
| `payload_too_large` | 413 |
| `rate_limited` | 429 |
| `apns_unavailable` | 502 |

Rate limiting is an edge responsibility, not a Worker route. Cloudflare zone
rate limiting rules should reject `/v1/register` at approximately 10 requests
per minute per source IP and `/v1/send` and `/v1/activity` at approximately
120 requests per minute per source IP, using separate counters per route. The
edge rejection body is JSON
`{ "ok": false, "error": "rate_limited" }`. The Worker does not maintain IP
counters or issue this edge rejection. See [docs/OPS.md](docs/OPS.md) for the
rule settings and required production verification.

If APNs was reached, the relay returns HTTP 200 with
`{ok: apnsStatus === 200, apnsStatus, reason?, apnsId?, retryAfter?}`. APNs
status and reason are passed through, including APNs errors. An unreachable
APNs endpoint or timeout returns 502 `apns_unavailable`.

## Fixture format

Fixtures contain literal, synthetic values only—never production tokens,
secrets, or dynamic placeholders. Request bodies and APNs IDs are fixed.
Both relay and plugin replay runners reject unknown keys in `config` before
any replay.

Each request fixture is one JSON file in `wire/fixtures/v1/requests/`:

```json
{
  "name": "health-ok",
  "config": {
    "registerSecret": "fixture-register",
    "prevSecret": "fixture-prev"
  },
  "request": {
    "method": "GET",
    "path": "/health",
    "headers": {},
    "body": null
  },
  "apnsMock": null,
  "response": {
    "status": 200,
    "body": {
      "ok": true,
      "contract": ["v1"],
      "version": "0.1.0"
    }
  },
  "pluginClass": "ok",
  "supersededBy": "replacement-fixture-name"
}
```

`config` is optional and may contain only optional string fields
`registerSecret` and `prevSecret`. It applies to the entire file. Omitted
`config` means `{}`; an omitted key leaves that Worker binding unset. Replays
always start with a fresh `RELAY_MASTER_SECRET` value of `fixture-current`,
set `RELAY_REGISTER_SECRET` from `registerSecret`, and set
`RELAY_MASTER_SECRET_PREV` from `prevSecret`.

`request` is passed to the Worker with its method, path, headers, and body.
`body: null` is used for GET; a JSON value is serialized as JSON, while a
string is sent verbatim (useful for malformed-JSON cases). `apnsMock` is
optional: omitted or `null` means no APNs call is expected. A response object
`{status, reason?, apnsId?, retryAfter?}` supplies one APNs response;
`{unreachable: true}` simulates an unreachable upstream. The runner fails if
the mock is unused or consumed more than once. `response` is the expected
relay HTTP status and JSON body.

An optional top-level `edge: "rate_limited"` selects the replay runner's
Cloudflare edge adapter. That adapter returns the configured 429 JSON response
without invoking the Worker; it is not evidence that a deployed Worker or
`workers.dev` endpoint has edge rules.

`pluginClass` is the plugin's expected classification:
`ok | bug | relay-fault | token-dead | re-key | throttled | transient`.
Malformed client input is `bug`.

Sequence fixtures live in `wire/fixtures/v1/sequences/` and use the same
per-step shape, with a required ordered `steps` array. They may also have
`config` and `supersededBy`:

```json
{
  "name": "register-then-send",
  "config": { "registerSecret": "fixture-register" },
  "steps": [
    {
      "request": {
        "method": "POST",
        "path": "/v1/register",
        "headers": {},
        "body": {
          "token": "abababababababababababababababababababababababababababababababab",
          "kind": "alert",
          "environment": "production",
          "topic": "com.emeraldpi.barb"
        }
      },
      "apnsMock": null,
      "response": { "status": 200, "body": { "ok": true, "sendKey": "fixture-send-key" } },
      "pluginClass": "ok"
    },
    {
      "request": {
        "method": "POST",
        "path": "/v1/send",
        "headers": {},
        "body": {
          "token": "abababababababababababababababababababababababababababababababab",
          "sendKey": "fixture-literal-send-key",
          "environment": "production",
          "topic": "com.emeraldpi.barb",
          "data": { "v": 1, "type": "test", "rid": "registration-1" }
        }
      },
      "apnsMock": { "status": 200, "apnsId": "fixture-apns-id" },
      "response": { "status": 200, "body": { "ok": true, "apnsStatus": 200 } },
      "pluginClass": "ok"
    }
  ]
}
```

A sequence shares one fixed clock, Worker environment, and client state across
all steps. The client replay takes `sendKey` from a successful register
response and uses it on the next send/activity request; no placeholder is
needed in fixture JSON. Each new fixture file still gets fresh bindings.

## Safety and implementation status

The Worker request body limit is 8192 UTF-8 bytes. The relay does not enable
CORS, and `console.*` is prohibited in `src/`. `wrangler.toml` contains no
account ID or secret values and has observability disabled. Do not add KV,
D1, or R2 storage. The APNs payload limit is 4096 UTF-8 bytes.

`GET /health`, `POST /v1/register`, `POST /v1/send`, and
`POST /v1/activity` are implemented. Send/activity requests validate their
authentication tuple before any APNs call, and relay-side errors remain
distinct from APNs results. The shared payload builder and contract types are
available in `wire/v1.ts` so the relay and plugin use one serializer and one
definition.
