# ADR 0012: Shared ready-order synchronization

- Status: Accepted
- Date: 2026-08-07

## Context

The fulfillment scheduler and Dashboard previously queried TCGplayer's ready-to-ship queue through separate clients and caches. Dashboard Refresh could therefore reveal an order without submitting it to durable reconciliation, while a scheduled synchronization did not update an already loaded Dashboard. The all-orders workspace could also overwrite the Dashboard queue with a locally filtered historical result.

Order summaries contain buyer information, so persisting a second browser-oriented order database would also expand the application's retained customer data without improving fulfillment reliability.

## Decision

The running service owns one in-memory authoritative ready-order source and one synchronization coordinator:

1. Scheduled polling and Dashboard `Sync now` invoke the same fulfillment workflow.
2. The workflow refreshes the shared ready-to-ship source exactly once, reconciles that result against durable workflow state, and dispatches configured actions.
3. Dashboard, Orders, and the master pull list share a visible-tab timer that reads `GET /api/orders/ready/snapshot` every five seconds. The route returns the latest in-memory aggregate with its original fetch time and connection issues, or JSON `null` before the first sync and after a credential change. It never queries a provider. The separate `GET /api/orders/ready` aggregate query remains available for clients requesting a marketplace read.
4. Dashboard `Sync now` uses a same-origin-protected `POST` action. It invokes the fulfillment workflow and coalesces with an active scheduled run. A page visit, background snapshot refresh, link preview, or other read can never dispatch fulfillment actions.
5. A confirmed shipment mutation removes the order from the shared snapshot immediately; a subsequent synchronization remains authoritative.
6. The historical Orders workspace remains a separate last-three-months query. Its results never populate the Dashboard queue. Queue changes trigger reconciliation only while Orders is visible. One immediate read and one delayed retry are allowed per change. Accepted shipments stay blocked until a successful read for that connection confirms reconciliation. Adding tracking refreshes only the open order detail.
7. Shared order summaries remain memory-only. Durable workflow state continues to retain only the minimal identifiers, statuses, rule decisions, and action outcomes required for idempotency and auditability.

## Consequences

- The Dashboard and automated fulfillment operate on the same ready-to-ship result.
- Dashboard visits do not duplicate the scheduler's ready-order API search.
- Dashboard visits and background snapshot reads cannot dispatch printing or any other fulfillment action.
- `Sync now` may dispatch configured fulfillment actions because it is a real manual synchronization, not a display-only refresh.
- Restarting the process clears the in-memory snapshot; the scheduler's immediate startup synchronization repopulates it.
- Historical Orders refreshes still use their own bounded API query and cache.
