# barb-push-relay

Stateless Cloudflare Worker that forwards Barb push notifications to APNs.

Cloudflare Worker, EmeraldPi-hosted; forkable. Wire contract `v1` (path
prefix `/v1`).

## Deployments

Deployments are performed by [GitHub Actions](https://github.com/EmeraldPi/barb-push-relay/actions/workflows/deploy.yml)
from the exact commit that passed CI. Commits to `main` deploy to staging.
Production deploys require a stable `relay-vX.Y.Z` tag and the protected
`production` GitHub environment; release-candidate tags such as
`relay-v1.0.0-rc.1` never deploy to production. Configure required reviewers,
tag restrictions, and environment-scoped Cloudflare credentials in repository
settings before enabling deployments.

Provision relay secrets directly on each Worker with `wrangler secret put`;
the deploy workflow credentials are only for publishing the Worker. Staging
and production must use different `RELAY_MASTER_SECRET` values. See
[the operations runbook](docs/OPS.md) for release checks and rotation.

## Threat model and revocation limits

An APNs device token is the capability: anyone who holds it can ask the hosted
relay to mint a deterministic `sendKey` for that token, kind, environment, and
topic. A `sendKey` remains valid until the master secret rotates. A leaked
token can be used to send unwanted notifications to that device; rate limits,
the topic allowlist, strict token validation, and an optional registration
secret reduce exposure but do not revoke a token.

Unregistering a device or forgetting a gateway stops that gateway from sending,
but does not stop another party that already has the token. The relay cannot
revoke a particular token or key. Rotating the master secret invalidates all
keys derived from the prior secret once `RELAY_MASTER_SECRET_PREV` is removed;
during the documented 30-day migration window, old keys remain accepted.
Already delivered notifications cannot be recalled. A user who needs a new
device token must delete and reinstall Barb.

## Design spec

The authoritative design lives in Barb (sibling checkout) until the relay
parts move here:

`../Barb/docs/superpowers/specs/2026-12-02-barb-companion-push-design.md`

## Privacy

The Worker processes APNs tokens, send keys, topic, notification content, and
request identifiers in transit to authenticate and forward a push. Analytics
Engine metrics contain only the six bounded fields described in
[PRIVACY.md](PRIVACY.md). Cloudflare request-metadata retention and account
logging settings must be verified before production; this repository does not
claim that platform-level retention has been checked.

## License

MIT — see [LICENSE](./LICENSE).
