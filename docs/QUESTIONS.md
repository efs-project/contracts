# Open Questions

Tier 1 and Tier 2 questions blocking work in this repository.

> **Current state (2026-07-23): no active repo-local blockers.** The questions
> previously listed here were settled for v1. EFS v2 architecture questions
> belong in the planning vault's owner-decision inboxes, not in this file.

See `docs/agent-workflow.md` for escalation rules.

## Open

### [tier-2, 2026-12-04, claude-opus-5.5] Specs say `forSchema` restricts what attaches to an anchor; the code doesn't

`specs/02-Data-Models-and-Schemas.md` (ANCHOR fields) says `forSchema` "enforces what type of data can be attached to this anchor". Nothing enforces it: EdgeResolver accepts any attestation as a PIN or TAG definition and never reads the anchor's `forSchema`. Separately, `specs/04-Core-Workflows.md` and `specs/overview.md` describe the router's walk as `resolvePath` only and leave out the leaf rule (DATA-bucket anchor first, then the generic one).

- **A (default):** correct the specs to describe the code. `forSchema` partitions names (unique per parent, name, `forSchema`) and tells readers files from folders; it is not a write-time guard. Document the leaf rule.
- **B:** make the code match the spec with a write-time guard in EdgeResolver. That is an upgrade of the Safe-owned Sepolia resolver and changes what v1 accepts.

Blocks only the spec edit. Background and the live-Sepolia scan: `docs/FUTURE_WORK.md`, "A DATA PIN on a generic (folder) anchor resolves differently per reader".

## Recently resolved

### Devnet and Sepolia proxy pattern

Resolved by the Sepolia deployment, which implements ADR-0048 (still marked
Proposed): the v1 schema resolvers use `TransparentUpgradeableProxy` plus
`ProxyAdmin`. The deployed contracts are
Safe-owned and remain upgradeable; no burn timeline is active. See
`docs/CHAINS.md`.

### Multi-lens merge semantics

Resolved for v1 by ADR-0031: ordered, first-attester-wins fallback. A
newest-across-lenses merge mode was not added.

### Production EFS client repository

The separate `efs-project/client` repository exists but is a legacy v1 client,
not the implementation target for Client v2.

## How to add a question

Add only a Tier 1 or Tier 2 blocker after surfacing it in chat:

```markdown
### [tier-N, YYYY-MM-DD, agent-name] Short title

State the concrete fork, options, default, and exactly what it blocks.
```

Task-local questions belong in code comments. Nice-to-have work belongs in
`docs/FUTURE_WORK.md`. Cross-repo and v2 architecture choices belong in the
planning vault.
