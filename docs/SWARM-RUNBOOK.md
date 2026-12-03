# Swarm in EFS v1 — Explorer configuration

**The runbook is in the v1 SDK:**
[`efs-project/sdk` → `scripts/swarm-trial/RUNBOOK.md`](https://github.com/efs-project/sdk/blob/main/scripts/swarm-trial/RUNBOOK.md).
It covers the fork and mock-Bee harness, writing the trial files, the SDK and
Explorer read-backs, and the steps a later live run needs. This page holds only
what is specific to the v1 Explorer (`packages/nextjs`). Behaviour is specified in
[`specs/overview.md`](../specs/overview.md) ("Fingerprint checks" and "Swarm in the
v1 Explorer"); the reasoning is in [`docs/decisions.md`](./decisions.md) (2026-12-01).

## Build or run the Explorer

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
- Without the variable, Swarm files show "isn't set up to open Swarm files";
  HTTPS-gateway mirrors still preview and verify.
- `NEXT_PUBLIC_*` values are compiled in: after changing one in `.env.local`, a
  dev server needs a hard reload; a static export needs a rebuild.

**Against a Sepolia fork** (the SDK harness's anvil), put these in
`packages/nextjs/.env.local` and run `yarn dev`:

```bash
NEXT_PUBLIC_TARGET_CHAIN=sepolia
NEXT_PUBLIC_SEPOLIA_RPC_URL=http://127.0.0.1:8565
NEXT_PUBLIC_SWARM_GATEWAY=<Bee API origin, or the mock Bee>
NEXT_PUBLIC_SWARM_GATEWAY_ALLOW_LOCAL_HTTP=1   # only for a localhost mock
```

Then open `http://localhost:3000/#sep/<folder>/<file>`. The curator is in the
default lenses; otherwise add `?lenses=<writer>`.

## What the Explorer should show

| Case                              | Expected                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------- |
| HTTPS gateway mirror, right hash  | badges **HTTPS** + **Fingerprint matches**, preview                             |
| HTTPS gateway mirror, wrong bytes | **Not shown** — "doesn't match the fingerprint…"                                |
| HTTPS mirror, legacy `0x` hash    | **HTTPS** + **Not checked**, preview                                            |
| `bzz://` root, right hash         | fetched and checked automatically, **Swarm** + **Fingerprint matches**, preview |
| `bzz://` root, wrong bytes        | "Not shown. The copy from <host> doesn't match…", **Try again**                 |
| `bzz://` root, no hash            | notice + **Download without checking** (saves `application/octet-stream`)       |
| `bzz://` root, unreadable hash    | notice, nothing fetched                                                         |
| both mirrors                      | the author's newest of `https`/`bzz` serves (same router tier)                  |

**Writes:** **+ Add → File → Paste Link**, then paste `bzz://<root>/`. Expect
"Detected: Swarm", or, without `/transports/swarm` on that chain, "This network
isn't set up for Swarm links yet". Live Sepolia has no `/transports/swarm`
(checked 2026-12-01); any attester can create it, but the name is then permanent
and shared, so creating it there is the owner's decision, not a dev step. An
`https://<gateway>/bzz/<root>/` mirror needs no new anchor. **Fetch Info** fills
the size and fingerprint from the gateway copy; set the content type and press
**Create**. A link that may
carry a Swarm key is refused as you type. Nothing in the Explorer writes to chain
unless a person presses Create.

The Explorer reads only public roots (`bzz://<64 hex>/`). A pathed
`bzz://<ref>/<path>` mirror shows "can't open" in the Explorer, though the SDK
reads it.
