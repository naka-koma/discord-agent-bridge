# Agent instructions

## Read before changing code
- Read README.md, docs/architecture.md, and docs/milestone-1.md. Treat the milestone acceptance tests as the boundary.
- Keep the core provider-neutral. The Discord transport is separate from routing, storage, and agent adapters.
- Do not add project-specific personas, actual account IDs, real channel logs, service hostnames, or credentials. Examples must be synthetic.
- Port only code that you have authored or that has compatible licensing and attribution. Do not copy code from another project into this repository by default.

## Public-repository privacy gate (mandatory)
- Every public surface must be deployment-neutral: source, configuration, README, designs, screenshots, fixtures, commit/branch names, release notes, issues, PR titles/bodies/comments, and CI logs. Never include operator/assistant/persona names, personal or work correspondence, device details, local paths, platform IDs, real domains/IPs, account or billing details, private links, secret values, or logs from a real deployment.
- Discuss only reusable behavior, rationale and verification. Use invented examples such as `guild-example` and `agent-example`. Do not reproduce private review transcripts or explain which operator requested a rule. Service and protocol product names are allowed when relevant to portability.
- Before any push or public post, review the staged diff and the exact final title/body. Check added files and captured outputs for private identifiers, credentials and URLs. Never attach an unreviewed screenshot, log, environment dump or configuration export. If anything cannot be sanitized with confidence, stop and ask privately instead of publishing it.

## Correctness and security
- Default deny: permit only explicitly configured guilds/channels and participants. Ignore bots, webhooks, untrusted system events, and out-of-scope content before invoking an adapter.
- Route an explicit mention first. A reply to a known bot message or an active same-user conversation may continue that agent. Ambient messages are ignored unless the channel explicitly opts in to a default agent.
- Use stable session mapping, message-ID deduplication, one in-flight job per conversation, and authenticated callbacks. A model must not choose arbitrary Discord recipients.
- Separate bot, adapter, and operator credentials. Do not surface secret values or raw user content in logs, fixtures, exceptions, test snapshots, or public docs.
- No automatic retry of an ambiguous side effect without a verified, stable idempotency key or a confirmed reconciliation result.

## Workflow
- Implement only the approved milestone. Use synthetic fixtures, a fake gateway and a fake agent; avoid production accounts and external requests in tests.
- Run the repository's type check and tests before claiming completion. Document exact commands and the unresolved risks.
- Do not publish a GitHub release, deploy a Worker, add scopes to a real Discord app, change billing, or activate external integrations without explicit approval.
- Do not push changes yourself during the initial implementation handoff. Leave a reviewable local diff for the coordinator.
