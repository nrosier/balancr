# Security model

How Balancr defends its container, its outbound network access, and its
secrets — and where each of those defenses stops on purpose. For decisions
about specific reported findings that were deliberately *not* changed, see
[`decisions.md`](decisions.md).

## Container

The container runs as UID 1000, non-root, on a read-only root filesystem, with
every Linux capability dropped and `no-new-privileges` set. Everything
writable is the one volume — SQLite and Actual's sync cache — plus a 64 MB
`tmpfs` for `/tmp`.

None of that is taken on trust, because all of it is configuration until
something checks it. `scripts/verify-image.sh` starts the built image with
exactly the flags `compose.yaml` uses and then asks the running container:
which uid is this, does `/app` really refuse a write, does `/data` really
accept one, is `CapEff` all zeroes, do both native modules load, and does the
image's own `HEALTHCHECK` command actually work — a broken one makes Docker
restart a perfectly healthy container every interval, forever. CI runs it on
every image build and records the image size and the time to first response
in the job summary, so a change that doubles either is something a reviewer
walks past rather than has to go looking for. By hand:

```sh
docker build --build-arg GIT_REVISION="$(git rev-parse HEAD 2>/dev/null || echo unknown)" -t balancr:test . && scripts/verify-image.sh balancr:test
```

## Image signatures

Every image that `release.yml` publishes to `ghcr.io/nrosier/balancr` is signed
with Cosign keyless signing: the release job's GitHub OIDC token is exchanged
for a short-lived Fulcio certificate naming the workflow, and the signing event
is recorded in the Sigstore Rekor transparency log. There is no key to leak or
rotate. The signature is made over the image digest, so one signature covers
every tag that points at it (`edge`, `sha-*`, `X.Y.Z`, `X.Y`, `latest`). The
release job verifies the signature right after writing it.

To check an image came from this repository's release workflow, pin the exact
workflow path and release tag:

```sh
cosign verify \
  --certificate-identity="https://github.com/nrosier/balancr/.github/workflows/release.yml@refs/tags/vX.Y.Z" \
  --certificate-oidc-issuer="https://token.actions.githubusercontent.com" \
  ghcr.io/nrosier/balancr:X.Y.Z
```

`edge` and `sha-*` images are built from `main`, so their identity ends in
`@refs/heads/main` instead. To accept those, or any release of this repository,
use the looser regexp form:

```sh
cosign verify \
  --certificate-identity-regexp="^https://github.com/nrosier/balancr/\.github/workflows/release\.yml@refs/(tags/v.+|heads/main)$" \
  --certificate-oidc-issuer="https://token.actions.githubusercontent.com" \
  ghcr.io/nrosier/balancr:edge
```

Signing uses cosign 3.x, which writes the signature as a Sigstore bundle
attached to the image as an OCI referrer. Verify with cosign 3.x; cosign 2.x
finds nothing unless you add `--new-bundle-format` (checked with 2.6.1). Only
images published from `2.6.1` on are signed, so older tags such as `2.6.0`
report `no signatures found`. `edge` is signed from the first `main` build that
contained the signing step.

The signature is stored in the registry next to the image: GHCR lists it as a
`sha256-<hash>` tag (the referrers fallback index), and older cosign versions
wrote it as `sha256-<hash>.sig`. `cosign tree` shows it. Any registry cleanup or
retention policy must keep both the `sha256-<hash>` and `sha256-<hash>.sig`
tags, and the manifests they point to: deleting one makes that image
unverifiable.

## Vulnerability scanning

Three layers, only one of which blocks a merge.

- **Gate.** `image.yml` scans the built image with Trivy and fails on fixable
  CRITICAL/HIGH. `ci.yml` runs gitleaks over the full history and
  `npm audit` on production dependencies.
- **Reporting.** `security-scan.yml` builds a CycloneDX SBOM with Syft, scans
  it with Grype, and runs Trivy over the repository for vulnerabilities,
  secrets and Dockerfile/IaC misconfiguration. Results land in GitHub Code
  Scanning under the categories `grype-engine` and `trivy-engine`, next to
  alerts from other tools. It never fails on a finding and is not a gate.
  It also runs weekly, which catches CVEs disclosed after a merge; a
  scheduled run with High/Critical findings opens or updates one
  `security`-labelled issue.
- **Outside the repo.** Harbor scans the published image on its own, and
  GitHub native secret scanning with push protection is enabled.

**Known residual: the base image's bundled npm.** The Chainguard `node` runtime
image ships npm under `/usr/lib/node_modules/npm`, with its own `glob` and
`minimatch` copies. They are not part of Balancr's lockfile, nothing at runtime
calls npm (the entrypoint is `node dist/main.js`), and this repo cannot change
them: the runtime stage has no shell to delete them, and the pinned digest is
already Chainguard's current `latest`. The fix arrives with a Chainguard rebuild
that bundles a fixed npm; the Renovate digest bump picks it up. Until then
Harbor/HarborGate keeps reporting those two MEDIUM advisories (CVE-2026-118764,
CVE-2026-118773) against the image. The application's own copies are pinned past
the fixed versions (`overrides` in `package.json` forces `minimatch` 11.0.5).

The published image is not scanned by `security-scan.yml`. Token scopes follow
the split: the job that runs third-party scanners has `security-events: write`
(and `id-token: write`, reserved for a future SBOM attestation), and only the
separate reporting job has `issues: write`. See [`ci.md`](ci.md#security-scanyml--push-to-main-pull-request-weekly-manual).

## Egress

Balancr refuses to connect to a host nobody configured. The allowlist is
derived from `.env` and tenant integration rows — Actual, Ghostfolio, the OIDC
issuer and the fixed host for each selected built-in AI provider — so there is
no second list to keep in step: moving Ghostfolio to a new hostname needs no
edit here.

| | |
|---|---|
| `EGRESS_MODE=enforce` | the default: refuse the connection and log the host |
| `EGRESS_MODE=warn` | allow it and log the host — how to see what a new dependency wants before deciding whether it should have it |
| `EGRESS_MODE=off` | leave `fetch` alone |
| `EGRESS_EXTRA_HOSTS` | additional hostnames to allow, including an outbound proxy or approved custom AI endpoint |

A denial logs the host and never the path or query, because on an
exfiltration attempt the query string *is* the data being exfiltrated.

What this defends against is a dependency rather than a network. This process
holds the Actual password, the Ghostfolio token, the selected AI key and a
database of your finances, and the realistic attack on that is a compromised
transitive package posting the lot somewhere. It wraps global `fetch`, so it
covers the Ghostfolio adapter, the Gemini SDK, the native Anthropic client,
`openid-client` and anything else using the standard API; it does **not**
cover a library that reaches for `node:http` directly, a native module, or a
child process, and it is not a sandbox — code running in this process can put
the original `fetch` back.
So: a real barrier against accidental and casual exfiltration, an audit trail
for anything unexpected, and no claim to stop an attacker who already runs
code here. That last one is what the network layer is for, and it is worth
having as well: Docker networks cannot express this application-level host
allowlist, so that version of the rule lives on the host firewall or in
whatever egress gateway the network already has.

An allowlist rather than a blocklist, because the question this answers —
which few hosts may this process reach — is small and enumerable, while "which
hosts are dangerous" is not: a blocklist could never keep up with an unknown
compromised dependency reaching for an address nobody thought to list. The
trade-off is that every check here is a hostname string match, never a check
of the IP that name resolves to — so a host already on the list (an
`EGRESS_EXTRA_HOSTS` entry, or Actual/Ghostfolio's own configured URL) whose
DNS record is later hijacked would still pass (#467). This is a different
trust assumption than the "attacker who already runs code here" one just
above: rebinding an approved host needs no code running in this process at
all, only control of the DNS record for a name the operator already trusted
when they added it — a compromised registrar or DNS provider, or a domain
that lapsed and was re-registered by someone else. That gap is left
undefended on purpose: closing it needs a `fetch` dispatcher that inspects the
resolved socket address before the handshake completes, which is real ongoing
complexity for a threat that requires the attacker to first gain that DNS
control. A hostname nobody approved is refused regardless of what it resolves
to; that part never depends on DNS at all.

### Per-tenant scoped hosts

A tenant's own Actual/Ghostfolio URL is not in the allowlist above — it is
granted only for the duration of a call made on that tenant's behalf, via
`withScopedHost` in `src/egress.ts` (#535, #536). This keeps one tenant's
configured integration host from permanently widening what *any* fetch in the
process can reach. The mechanism's current implementation (a process-global
map rather than a per-call context) has a narrower residual gap — see
[#548](https://github.com/nrosier/balancr/issues/548).

Tenant-controlled Actual/Ghostfolio URLs are themselves unrestricted — no
scheme check, no block on private/internal addresses — because self-hosted
Actual/Ghostfolio commonly run on plain `http://` over a LAN or Docker
network. See [`decisions.md`](decisions.md#tenant-owners-are-trusted-to-choose-integration-destinations)
for that trust assumption spelled out.

### Wealthfolio

The Wealthfolio adapter (`src/adapters/wealthfolio/`) reads over MCP with a
personal access token, which it sends as an `Authorization: Bearer` header on
**every `/mcp` request** to the configured URL (the health check sends no
token). Over plain `http://` that header, and so the token, crosses the network
in clear text; use `https://` unless the whole path is a network you control.
Create the token with an expiry and as a read-only token (Wealthfolio's read
scopes): the adapter only ever calls eight read tools, and its probe reports
`shape-mismatch` for a token whose tool list includes a tool not marked
read-only (the sync is intended to stop on that once the jobs are wired), but
the token's scopes are the one thing it cannot enforce. The URL is trusted
under the same decision as Actual and Ghostfolio above. The adapter does not
follow redirects (a `Location` never receives the token), reads at most 4 MiB
of any reply and stops the download at that point, and keeps the token and URL
out of logs and error messages.

## The `.env` file

It holds the Actual password, the Ghostfolio token, the initial Gemini key,
the session secret and the backup passphrase — the whole set, in plain text.
`chmod 600 .env`, which the quick start does, and which Balancr checks at
every start: a group- or world-readable file gets one warning naming the mode
and the command that fixes it. A warning, not a refusal — the mode of a file
is not a reason to leave someone without their budget page.

Inside a container there is normally no such file at all: compose reads
`.env` on the host and passes the values as environment variables, so the
check is silent there and speaks up for installs running from source.
