# Discord Agent Bridge

A Cloudflare Workers project for having natural Discord conversations with independently hosted agents. Each configured agent can use its own Discord application identity. A conversation bridge should not dictate an agent's persona or model provider. Participants stay in Discord for the full exchange.

**Status:** specification and prototype. No live integration, hosted service, or product endorsement is implied. See [architecture](docs/architecture.md) and [milestone 1](docs/milestone-1.md).

The target runtime is Cloudflare Workers. Local Node.js is for development and tests, not a production dependency. This repository does not include a bot token, an agent token, or a deployed URL. No license has been selected yet.
