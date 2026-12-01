# Swarm in EFS v1 — Explorer runbook

How to run and check Swarm files in the v1 Explorer (`packages/nextjs`), on a fork
today and on live Sepolia later. Behaviour is specified in
[`specs/overview.md`](../specs/overview.md) ("Fingerprint checks" and "Swarm in the
v1 Explorer"); the reasoning is in [`docs/decisions.md`](./decisions.md)
(2026-12-01). The SDK side (writing the trial files, the mock Bee harness and the
SDK read-back) lives with the v1 SDK (`efs-project/sdk` PR #10).

## Two tiers

| Tier | Mirror                                                                     | Needs                                      |
| ---- | -------------------------------------------------------------------------- | ------------------------------------------ |
| (a)  | `https://<bee-gateway>/bzz/<root>/` under the existing `/transports/https` | nothing new on chain                       |
| (b)  | native `bzz://<root>/`                                                     | a `/transports/swarm` anchor on that chain |

Live Sepolia (checked 2026-12-01) has `/transports/https` but **no**
`/transports/swarm`. Any attester can create it (EFSIndexer only checks the name,
the parent, depth and a duplicate), but the name is then permanent and shared, so
creating it on a live chain is the owner's decision, not a dev step.

## Build the Explorer

```bash
cd packages/nextjs
NEXT_PUBLIC_SWARM_GATEWAY=https://api.gateway.ethswarm.org yarn build
```

- The value must be a Bee **API** origin (CORS GET for the Explorer's origin;
  `GET /bzz/<root>/` returns the file). `https://gateway.ethswarm.org` is a
  landing page, not an API.
- A local Bee or test mock on plain http also needs
  `NEXT_PUBLIC_SWARM_GATEWAY_ALLOW_LOCAL_HTTP=1` and must be on
  `localhost`/`127.0.0.1`/`[::1]`. Never set that for a public build.
- Without the variable, Swarm files show "isn't set up to open Swarm files"; tier
  (a) HTTPS-gateway files still preview and verify.

## Check on a fork (what passed on 2026-12-01)

1. `yarn preview` (local Sepolia fork, deploy, Next.js). If the views in
   `deployedContracts.ts` (31337) don't match where the deploy put them, point the
   local entries at the logged addresses for the session and restore the file after.
2. Attest test files directly (the Explorer and SDK both can): a DATA, a
   `contentType` and `contentHash` PROPERTY, the mirror(s), a placement PIN, and a
   visibility TAG on the folder. For tier (b), first create `/transports/swarm` on
   the fork.
3. Open `/#/<folder>/<file>?lenses=<writer>` and expect:

   | Case                       | Expected                                                                        |
   | -------------------------- | ------------------------------------------------------------------------------- |
   | tier (a), right hash       | badges **HTTPS** + **Fingerprint matches**, preview                             |
   | tier (a), wrong hash       | **Not shown** — "doesn't match the fingerprint…"                                |
   | tier (a), legacy `0x` hash | **HTTPS** + **Not checked**, preview                                            |
   | tier (b), right hash       | fetched and checked automatically, **Swarm** + **Fingerprint matches**, preview |
   | tier (b), wrong hash       | "Not shown. The copy from <host> doesn't match…", **Try again**                 |
   | tier (b), no hash          | notice + **Download without checking** (saves `application/octet-stream`)       |
   | tier (b), unreadable hash  | notice, nothing fetched                                                         |
   | both mirrors               | the author's newest of `https`/`bzz` serves (same router tier)                  |

4. Writes: **+ Add → File → Paste Link**, paste `bzz://<root>/`. Expect "Detected:
   Swarm" (or, without `/transports/swarm`, "This network isn't set up for Swarm
   links yet"). **Fetch Info** fills the size and fingerprint from the gateway copy;
   set the content type, **Create**, then open the file under the writer's lens.
   A 128-hex key-shaped link is refused as you type.

## Live Sepolia, when approved

Decisions first: whether to create `/transports/swarm` (name, attesting account)
and which account writes the trial files (the curator `0x11CbE1b6…9912` shows in
the Explorer's default lens). Then:

1. Upload the files to Swarm and record each public root and sha2-256 `contentHash`.
2. Write the files with the SDK's reviewed plan (tier (a) works with no anchor).
3. Build the Explorer with `NEXT_PUBLIC_SWARM_GATEWAY` and run step 3 above against
   `/#sep/<folder>/<file>`; keep a deliberately wrong-hash check local only.

Nothing in the Explorer writes to chain unless a person presses Create.
