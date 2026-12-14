# Local fixture protocol

This is an integration-test surface, not a production transport. The request and completion tokens are independent roles. Test credentials are generated or synthetic, never real provider credentials.

| Route | Role | Contract |
| --- | --- | --- |
| `POST /v1/ingest` | Ingest | Validates a normalized Discord event. Queues eligible events once by event ID. |
| `POST /v1/claim` | Adapter | Acquires one job for the configured agent, with an opaque conversation key and a dispatch nonce. |
| `POST /v1/complete` | Adapter | Accepts a matching job ID, nonce and result. A repeated identical completion does not create another reply. |
| `GET /v1/replies` | Transport | Reads a page of durable replies using an `after` cursor. The reply origin comes from the stored job, not the adapter. |

The test suite covers disabled-by-default activation, role isolation, out-of-scope events, persistent restart, ordered dispatch, participant separation, callback replay, and ambiguous outcomes. Request bodies are cleared on terminal state. Reply content is visible for at most one hour, and deduplication metadata expires after seven days. Alarms perform cleanup; access checks and filtering do not depend on an alarm firing exactly on time.

Currently there is one synthetic adapter and one object namespace. The fixture transport does not send to Discord, acknowledge posted replies, or record their Discord message IDs. Consequently, replies to a prior Bot message are not yet fully wired through the Worker; the fixture can continue an active explicit route, and the pure routing tests cover reply resolution separately. No direct provider session or 24/7 Gateway connection is claimed.

The pure Gateway reducer is tested separately for heartbeat/ACK, reconnect, checkpoint and fail-closed validation. It is not connected to a real socket host in this slice. Resume URL validation intentionally supports only the canonical Gateway hostname until an authorized live spike verifies any other legitimate shapes.

A separate REST sender is tested with an injected fetch. It targets the persisted origin, disables mention expansion, and never automatically re-sends an ambiguous result. It still needs a live transport host and durable reconciliation before use with Discord.
