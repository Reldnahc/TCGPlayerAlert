# 0039 — Scoped inventory reads

Status — Accepted

Opening local stock and saving a local quantity use the local ledger. Loading
listing prices for the whole table, viewing marketplace listings, importing,
running a marketplace audit and building a bulk repricing preview are explicit
bulk operations. An audit reads only the selected connection.
Recalculating after a fixed-price edit uses cached seller inventory only.
If the snapshot has expired or changed, the operator can request a new preview.

Single-item workflows use a separate inventory reader operation. A provider
must be able to resolve the requested variant or report a failure. Never fall
back to paging a store, and never count an unsupported or failed read as zero
stock. Repair and delist still reconcile across enabled inventory connections.
Replenishment checks reserves on the other connections and verifies its write
on the original seller's primary channel.
The three verification reads include waits of five and fifteen seconds so that
faster searches still allow time for marketplace indexing.

TCGplayer searches by seller, product and channel, then matches the exact SKU.
The adapter keeps a bounded index of observed inventory keys to catalog product
IDs so existing key-based mutations can issue a fresh scoped search. Only the
lookup identity is reused. Unknown keys require a new observation. ManaPool
uses its TCGplayer SKU endpoint. Neither provider reuses a cached quantity or
price for a mutation. This requires no persisted data or client package change.
