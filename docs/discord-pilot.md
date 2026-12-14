# Bounded Discord smoke trial

This path verifies a single real Discord round trip with a fixed reply. It deliberately does not activate an agent provider or ambient chat. The tested supported surface is a single allowed text channel and participant, with an explicit mention of the configured test bot followed by `bridge smoke test`. DMs, threads, other channels, other participants, bots, and arbitrary text are ignored.

## Safety gate

- Disabled by default. The gateway does not start when the Worker is deployed. An authenticated operator must explicitly start it, with fixture mode disabled.
- Configure one dedicated Discord bot. Grant only View Channel and Send Messages for the test channel. This test does not require Message Content Intent, Guild Members or Presence access.
- Store secrets as secrets in the execution environment. The pilot operator credential and the Discord bot token must differ. Do not put secrets or real IDs in this repository or a PR.
- Configure the guild, text channel, participant and bot IDs in deployment settings (not source control), matching the router allowlist and single adapter identifier. The pilot verifies the bot identity before opening the Gateway.
- The pilot ends after one send attempt or 180 seconds. If sending may have succeeded, the outcome is reported as unknown and the message is not resent automatically. Operator stop is available. The trial does not claim deploy/eviction survival or 24/7 readiness.

## Configuration contract

`PILOT_ENABLED=enabled`, `PILOT_GUILD_ID`, `PILOT_CHANNEL_ID`, `PILOT_USER_ID`, `PILOT_BOT_ID`, `PILOT_OPERATOR_TOKEN`, `DISCORD_BOT_TOKEN`, `ADAPTER_AGENT_ID`, and `ROUTER_POLICY`. The policy permits the one test participant and bound adapter in the selected guild/channel with no ambient default. Do not enable `BRIDGE_FIXTURES` alongside the pilot.

Authenticated operator endpoints: `POST /v1/pilot/start`, `GET /v1/pilot/status`, and `POST /v1/pilot/stop`. They return fixed status values without echoing message content, secrets, or account identifiers. An invalid or missing configuration is rejected.

## Verification boundaries

The offline integration test runs the built Worker with local simulated Discord REST and WebSocket endpoints. It checks identity, accepts an allowed mention, ignores out-of-scope events, and checks a single REST reply targeted to the original message. The mock does not verify live Discord networking or the availability of any direct agent API. The real Discord and direct-provider tests are separate release gates.
