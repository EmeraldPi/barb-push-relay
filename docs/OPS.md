# Relay operations

## Deploy and verify

The `Deploy` workflow runs the same CI workflow for the commit it will deploy.
Commits to `main` deploy the `staging` Wrangler environment to workers.dev. A
production deployment is possible only for an exact stable tag of the form
`relay-vX.Y.Z`; release-candidate and other prerelease tags are rejected by the
release gate. The production job uses GitHub's `production` environment, so
configure required reviewers and restrict its allowed deployment refs to
relay release tags in repository settings. The workflow's exact `relay-vX.Y.Z`
check is authoritative and rejects release candidates such as `-rc.1`. Those
settings are external to this repository and must be verified by the owner.
Production deploys with workers.dev disabled and attaches the configured custom
domain.

Configure environment-scoped `CLOUDFLARE_API_TOKEN` secrets and
`CLOUDFLARE_ACCOUNT_ID` variables for both GitHub environments. Set
`RELAY_CUSTOM_DOMAIN` in the production environment. Use a deploy-only API
token. Do not put relay or APNs secrets in GitHub Actions: provision those on
their respective Workers with `wrangler secret put`. Staging and production
must have different master secrets and separate Analytics Engine datasets.

Provision these Worker secrets separately on each environment:
`RELAY_MASTER_SECRET`, `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_PRIVATE_KEY`
(base64-encoded p8), and `APNS_ALLOWED_TOPICS`. Set
`RELAY_MASTER_SECRET_PREV` only during master-secret rotation;
`RELAY_REGISTER_SECRET` is optional and unset on the hosted service. Do not
record secret values in this runbook.

Make the CI `verify` check required for pull requests to `main`. Configure the
protected production environment with required reviewers and stable-tag
relay-tag restrictions. The exact workflow gate still rejects all prerelease
tags before the protected environment is reached. GitHub branch and environment
protection are account settings, not enforced by files in this repository alone.

For each staging deployment:

1. Confirm the deployed SHA is the `main` commit reported by the completed CI
   run and that all contract fixtures replayed successfully.
2. Check the staging `/health` response for `ok: true`, contract `v1`, and the
   expected version.
3. Exercise registration and a push to the owner's Debug/sandbox device and
   TestFlight/production device. Confirm the APNs result and expected
   Analytics Engine point without recording tokens, keys, or notification
   bodies.
4. Verify the configured Cloudflare edge rate limits on the custom hostname
   as described below. A `workers.dev` staging hostname does not prove that
   zone-level rules are active.

### Staging handoff checkpoint — 2026-12-07

**Status: HEALTH RESULT REPORTED; deployment provenance and full handoff remain
unverified.** The relay owner reported that staging `/health` returned
`{"ok":true,"contract":["v1"],"version":"0.1.0"}` from commit `8de485c`.
This matches the local checkout's `main` HEAD and `package.json` version. The
report is the evidence available for this checkpoint; no staging URL, captured
response, or CI/deploy run ID was supplied, so this session did not independently
probe the endpoint.

The local checkout is six commits ahead of the read-only `origin/main` result
(`8de485c` versus `6e70232`). Therefore the reported SHA is not yet the published
`origin/main` commit, and the GitHub Actions deployment provenance is not
established by this health result. The previous statement that staging had not
been deployed or health-checked is superseded by the owner-reported response;
do not treat that response as full staging signoff. Before release, verify the
exact public CI/deployment SHA, fixture replay, both device smoke tests, and the
custom-hostname edge rules. A `workers.dev` health response does not verify
zone-level rate limits.

Before a production tag:

1. Complete and record the [privacy logging gate](../PRIVACY.md).
2. Confirm production's hostname, Worker secrets, APNs credentials, Analytics
   Engine dataset, and edge rules are configured independently of staging.
3. Confirm staging verification and CI passed on the exact commit being
   tagged. Obtain production-environment approval, then check `/health` and
   repeat the Debug and TestFlight smoke tests against production.
4. If verification fails, stop traffic/publishing and restore the last
   verified Worker deployment and configuration. Record the failed SHA and
   rollback evidence without including secrets or payloads.

**Stable-tag status as of 2026-12-07:** `relay-v1.0.0` is pushed at
`8de485c42c2b50b7fe4a7f66350274f51058f09d`. Production secrets were provisioned
through Wrangler; the initial production version has `workers_dev=false` and no
public target. The repository variable `RELAY_CUSTOM_DOMAIN` is set to
`push.getbarb.app`, and `getbarb.app` is an active zone in the account.

The tag push did not enqueue the Deploy workflow, so run
[47900161928](https://github.com/EmeraldPi/barb-push-relay/actions/runs/47900161928)
was manually dispatched against the tag. At 2026-12-07 19:33 UTC it remained
queued with zero jobs. GitHub Status reported an Actions major outage and
queue/run delays ([incident](https://stspg.io/cnznxb68y8n8)). No production
hostname mapping has been attached and production `/health` has not yet been
verified. After Actions recovers, confirm production health, edge rejection
behavior, and the production TestFlight smoke before publishing the plugin.
The [privacy logging gate](../PRIVACY.md) passed on 2026-12-07 with the
Cloudflare Logpull retention-flag API fault documented as a caveat: the account
and zone Logpush job lists are empty, and the owner reports no paid-plan
Log Explorer datasets. The legacy flag remains unverifiable through the API;
this is not a claim that the flag was observed disabled or that no data is
collected.

The scheduled `health.yml` workflow checks production metrics every 15 minutes
and fails on provider-auth/topic/update-frequency failures, more than 5% APNs
5xx or relay 502 failures among `/v1/send` and `/v1/activity` requests when at
least 20 such requests are present, or two consecutive failed health probes.
Failures use normal GitHub Actions notifications; ensure the owner watches
workflow failures. Set the repository variable `RELAY_HEALTH_URL`, repository
variable `CLOUDFLARE_ACCOUNT_ID`, and repository secret
`CLOUDFLARE_ANALYTICS_API_TOKEN` with Account Analytics Read permission. The
`RELAY_HEALTH_URL` value is the base URL; the workflow appends `/health`. The
workflow queries the production dataset `barb_push_relay` and stores only the
probe's `passed`/`failed` result in its short-lived `health-probe` artifact.
The first failed probe is recorded but does not alert when there is no
preceding probe artifact. Production dataset rows include both APNs sandbox and
production requests; the `environment` field describes the APNs endpoint, not
the deployed Worker.

The datapoint layout is one route index (`index1`), three allowlisted blobs
(`kind`, `environment`, `reason` in `blob1`–`blob3`), and two bounded statuses
(`httpStatus`, `apnsStatus` in `double1`–`double2`). Staging uses the separate
`barb_push_relay_staging` dataset.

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
as part of this relay code implementation.

## Secret rotation

### Relay master secret

1. Generate a new high-entropy master secret and securely retain the current
   value for rollback. Never put either value in source control, logs, tickets,
   or deployment notes.
2. Set `RELAY_MASTER_SECRET_PREV` to the current value, then set
   `RELAY_MASTER_SECRET` to the new value. Apply this independently to staging
   and production.
3. Verify registration and sends with the owner's Debug/sandbox and
   TestFlight/production devices. Watch `invalid_send_key` counts settle as
   clients re-register.
4. Keep the old secret in `RELAY_MASTER_SECRET_PREV` for 30 days, then remove
   it. Old derived send keys continue to work during that window.

Rollback by swapping the current and previous secret values back. This accepts
keys issued under either value while clients converge. If a secret may have
been exposed, coordinate the rollback and re-registration rather than
restoring a compromised value.

### APNs signing key

1. Create a replacement APNs key in Apple Developer. Keep the old key active.
2. Deploy the replacement credentials to staging and verify pushes to both a
   Debug/sandbox device and a TestFlight/production device.
3. Deploy to production and repeat both device checks. Keep the old key
   unrevoked for at least 7 clean days.
4. Revoke the old Apple key only after those 7 days. If any verification fails
   before revocation, restore the previous `APNS_KEY_ID` and
   `APNS_PRIVATE_KEY`; after revocation, create and verify another key instead
   of relying on rollback to the revoked key.
