# Console

`@theoffice/console` is the owner's web console, build plan [PR-09](../../docs/spec/13-build-plan.md#pr-09-console-v0). It reads as `office_console`, which may only `SELECT`, and writes nothing itself. Each owner command goes to `control`, which records the change and its event in one transaction ([G-70](../../docs/spec/15-gates.md)). Money comes from treasury's own state loader and core's `derive()`, so the console computes no money rule.

## Contract

### Read models: `read.ts`

`reads(pool, entity)` returns these. Each runs on the `office_console` pool.

| Read | Shape | Source |
|---|---|---|
| `cash(now)` | `Cash`: policy id and version, `derive()` of the treasury state, bank-feed time, open suspense count, each business with its active stop | `treasury(pool, entity).snapshot()`, `business`, `hold` |
| `inbox()` | `InboxRow[]`: requests in `pending_approval` whose latest hop names the owner, soonest `expires_at` first | `action_request`, `approval_hop`, `role`, `business` |
| `batch(now)` | `BatchItem[]`: open owner exceptions, those older than 7 days first, then by the `amount_cents` each blocks | `owner_exception`, `action_request`, `business` |
| `stops()` | `StopRow[]`: unreleased holds of class `stop` | `hold` |
| `standing(now)` | `StandingRow[]`: every standing authorization, live or lapsed | `standing_authorization` |
| `policy()`, `state(now)` | the latest policy version, and the treasury state with its policy | `policy_version`, treasury's loader |

### Commands: `server.ts`

`Control` is the part of [`authority(config)`](../control/authority/README.md) the console calls. Every command names the signed-in owner's role.

| Page action | Command | Refused when |
|---|---|---|
| Approve or reject in the inbox | `decide` with the request's own `expires_at` | the request left `pending_approval`, or its hop no longer names the owner |
| Done in the weekly batch | `clearException` with the minutes since the batch opened or the last item cleared | the exception is already cleared |
| Stop a business, or the whole portfolio | `stop` | |
| Resume | `releaseHold` | an open reconciliation difference (G-10) |
| Sign a policy version | `publishPolicy` with the document the owner's key signed | the signature does not verify, or `parsePolicy` refuses it (G-08). The console refuses a policy that fails `parsePolicy` before it offers a signature. |
| Sign a standing authorization | `signStanding` | `parseStanding` refuses it: an excluded act, over 90 days, bad caps |

### Pure parts

| Export | What it does |
|---|---|
| `previewPolicy(state, current, raw, at)` in `preview.ts` | `parsePolicy(raw)`, then `derive()` under the current and the proposed policy, and under the proposed one after the next `treasury.reviewed`, or the review's rejection |
| `verifyIdToken(token, keys, want)` in `entra.ts` | an RS256 ID token's signature, then `iss`, `aud`, `tid`, `nonce`, `exp`, `nbf` and `iat` |

## Sign-in and signatures

The owner signs in with Microsoft Entra ID: the authorization code flow with PKCE, as a confidential web app. `entra.ts` checks the ID token and admits only the configured owner object id. The session cookie is `HttpOnly` and `SameSite=Lax`, every form carries a per-session CSRF token, and the pages send a strict content security policy.

A policy version or a standing authorization carries the owner's Ed25519 signature over its canonical body, which `control` verifies against the owner key. The owner stores the private key once on the Signing key page. The browser keeps it in IndexedDB as a non-extractable WebCrypto key, so a page can ask it to sign but never read it.

## Run and test

| Command | Does |
|---|---|
| `pnpm --filter @theoffice/console test` | `tsc`, then `entra.unit.test.ts` and `preview.unit.test.ts` |
| `DATABASE_URL=... pnpm --filter @theoffice/console test:db` | `console.db.test.ts`: the Result, the preview against a real state, G-08, G-10, G-70, the weekly batch, the standing editor, and the Perf item |
| `DATABASE_URL=... node packages/console/perf.ts` | the inbox load at 500, 2,000 and 5,000 open requests, split into the HTTP load, the query and the render |
| `DATABASE_URL=... node packages/console/live/console.live.ts` | the Live item: Playwright drives the console through sign-in, approve, stop and resume, and a policy change, and writes `live/screenshots/` |

`harness.ts` builds a whole console on a throwaway database with a fake Entra tenant (`fake-entra.ts`). No real tenant or credential is used.

## Left to later pull requests

- `control` has no network API yet, so the harness runs `authority(config)` in the console's process. The console reaches it only through the `Control` port. The production wiring, where `control` checks the owner's session itself, lands with the deployment in PR-18.
- The signing key is a WebCrypto key, not a WebAuthn passkey. A passkey signs `authenticatorData` and a hash of `clientDataJSON`, not the canonical body that `verifyDocument` checks, so a passkey needs a new signed-document format in `packages/core/authority/signed.ts`.
- The weekly batch lists owner exceptions. The CEO's proposed standing authorizations and onboarding packets join it when their records exist.
- The office view, timeline and metric views: PR-16 and PR-15b.
