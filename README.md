# Discord Agent Bridge

A Cloudflare Workers project for natural Discord conversations with independently hosted agents. Each configured agent can use its own Discord application identity. A conversation bridge should not dictate an agent's persona or model provider. Participants stay in Discord for the full exchange.

**Status:** local fixture prototype. The Workers runtime is exercised with synthetic events and a fake adapter. Real Discord connectivity, direct provider adapters, and a hosted service are not verified. See [architecture](docs/architecture.md) and [milestone 1](docs/milestone-1.md).

## Reproduce the local checks

Node.js 24 or later is used for development and tests; it is not a production dependency.

```sh
npm ci
npm run check
npm test
npm run test:worker
```

The Worker test builds using Wrangler's dry-run mode, then exercises the artifact in a local Workers runtime. It does not deploy, contact Discord, or call an agent provider.

The fixture endpoints are disabled unless explicitly enabled with valid, separate role credentials and an allowlist. Do not enable them on a public deployment. [Fixture protocol](docs/fixtures.md) explains the synthetic contract and current limitations.

See the [bounded Discord pilot](docs/discord-pilot.md) for the opt-in, fixed-response trial. No license has been selected yet.
