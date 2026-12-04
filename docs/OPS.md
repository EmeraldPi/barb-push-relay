# Relay operations

## Cloudflare edge rate limits

Rate limiting is enforced before the Worker by Cloudflare zone-level Rate
Limiting Rules. The Worker intentionally has no IP counters and does not issue
the edge `rate_limited` response.

Create rules on the zone serving the relay's **custom hostname**. Use the
following settings, replacing `<relay-host>` with the exact deployed hostname:

| Rule | Match expression | Characteristic | Threshold |
| --- | --- | --- | --- |
| Register | `http.host eq "<relay-host>" and http.request.method eq "POST" and http.request.uri.path eq "/v1/register"` | IP (`ip.src`) | 10 requests per 60 seconds |
| Send | `http.host eq "<relay-host>" and http.request.method eq "POST" and http.request.uri.path eq "/v1/send"` | IP (`ip.src`) | 120 requests per 60 seconds |
| Activity | `http.host eq "<relay-host>" and http.request.method eq "POST" and http.request.uri.path eq "/v1/activity"` | IP (`ip.src`) | 120 requests per 60 seconds |

Keep the send and activity rules as separate counters so each endpoint gets
its own threshold.

For each rule, use the **Block** action and configure a custom response:

- Status: `429`
- Content type: `application/json`
- Body: `{"ok":false,"error":"rate_limited"}`
- Mitigation duration: 60 seconds, if supported by the zone's plan

Cloudflare's custom response is available for the Block action; its JSON
content type and 4xx status are supported. Available periods, characteristics,
and mitigation durations vary by plan, and rate limiting is approximate rather
than a precise request quota. Check the current zone's supported values in
[Cloudflare's rate-limiting parameters](https://developers.cloudflare.com/waf/rate-limiting-rules/parameters/)
before configuring the rules. Do not ship production if the zone cannot
provide these route-specific limits and the required JSON 429 response.

### Verification gate

Before production, verify all three rules on the deployed custom hostname:

1. Record the zone, relay hostname, rule IDs, account plan, configured periods,
   thresholds, and mitigation durations. Do not include credentials.
2. From a controlled test IP, make enough requests to each matching route to
   exceed its threshold. Malformed synthetic bodies are sufficient; do not use
   real device tokens.
3. Confirm the blocked response is HTTP 429 with JSON content type and exactly
   `{ "ok": false, "error": "rate_limited" }`. Confirm the response came from
   the Cloudflare edge, not the Worker.
4. Record the date, test IP, route, and observed status/body here or in the
   deployment record. Repeat after changing zones or rule settings.

Zone-level rules must not be assumed to cover a `workers.dev` hostname. A
`workers.dev` request that reaches the Worker without a zone rule is not a
successful rate-limit verification. If staging only has a `workers.dev`
hostname, record that limitation and verify the rules against the production
custom hostname before enabling production traffic.

Fixture steps may set top-level `edge: "rate_limited"` to exercise the replay
runner's edge adapter. The adapter synthesizes the Cloudflare response without
calling `Worker.fetch`; passing that fixture proves only the replay contract,
not a real Cloudflare deployment. No Cloudflare zone was inspected or changed
as part of the relay code implementation.
