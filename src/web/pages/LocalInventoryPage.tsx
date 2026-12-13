import { ReplenishmentPanel } from "./ReplenishmentPanel.js";
import { InventoryAudit } from "./InventoryAudit.js";
import { useEffect, useLayoutEffect, useMemo, useState } from "preact/hooks";
import type { LocalInventoryItem } from "../../local-inventory-contracts.js";
import type { MarketplaceInventoryObservation } from "../../local-inventory-workspace.js";
import type { InventoryItem } from "../../marketplaces/contracts.js";
import type {
  InventoryList,
  LocalInventoryImportPreview,
} from "../contracts.js";
import { uiApi } from "../api.js";
import {
  Button,
  EmptyState,
  Field,
  Notice,
  PageHeader,
  Spinner,
} from "../components/ui.js";
import { errorMessage, money, normalizedTokens } from "../utils.js";

export function LocalInventoryPage() {
  const [view, setView] = useState<"local" | "marketplace">("local");
  const [data, setData] = useState<InventoryList | null>(null);
  const [allLoaded, setAllLoaded] = useState(false);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [importPreview, setImportPreview] =
    useState<LocalInventoryImportPreview | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [importMessage, setImportMessage] = useState("");
  const [search, setSearch] = useState("");
  const [auditOpen, setAuditOpen] = useState(false);
  const [listingFilter, setListingFilter] = useState<
    "all" | "unlisted" | "listed"
  >("all");

  async function load(withListings = false) {
    if (loading) return;
    setLoading(true);
    setError("");
    try {
      const result = await (withListings
        ? uiApi.inventory()
        : uiApi.localStock());
      setData(result);
      setAllLoaded(withListings);
      setChecked(new Set());
      if (!withListings || result.issues.length > 0) setListingFilter("all");
    } catch (cause) {
      setError(errorMessage(cause, "Inventory could not be loaded."));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  function updateItem(
    item: LocalInventoryItem,
    listings?: readonly MarketplaceInventoryObservation[],
  ) {
    const id = item.localInventoryId;
    setData((current) =>
      current === null
        ? null
        : {
            ...current,
            items: current.items.map((entry) =>
              entry.localInventoryId === id ? item : entry,
            ),
            listings:
              listings === undefined
                ? current.listings
                : [
                    ...current.listings.filter(
                      (listing) => listing.localInventoryId !== id,
                    ),
                    ...listings,
                  ],
          },
    );
    if (listings !== undefined)
      setChecked((current) => new Set(current).add(id));
  }

  async function reviewImport() {
    if (importBusy) return;
    setImportBusy(true);
    setImportMessage("");
    try {
      setImportPreview(await uiApi.localInventoryImportPreview());
    } catch (cause) {
      setImportMessage(
        errorMessage(cause, "Marketplace stock could not be reviewed."),
      );
    } finally {
      setImportBusy(false);
    }
  }

  function openImport() {
    setImportOpen(true);
    setImportPreview(null);
    setImportMessage("");
    void reviewImport();
  }

  async function confirmImport() {
    if (importBusy || importPreview?.candidates.length === 0) return;
    setImportBusy(true);
    setImportMessage("");
    try {
      const result = await uiApi.importMarketplaceInventory();
      setImportMessage(
        `Imported ${String(result.createdCount)} local stock item${result.createdCount === 1 ? "" : "s"}. No marketplace was changed.`,
      );
      setImportPreview(null);
      setImportOpen(false);
      setData(result.workspace);
      setAllLoaded(true);
      setChecked(new Set());
      setListingFilter("all");
    } catch (cause) {
      setImportMessage(
        errorMessage(cause, "Marketplace stock could not be imported."),
      );
    } finally {
      setImportBusy(false);
    }
  }

  const listingsByLocalId = useMemo(() => {
    const grouped = new Map<string, MarketplaceInventoryObservation[]>();
    for (const listing of data?.listings ?? []) {
      if (listing.localInventoryId === undefined) continue;
      const current = grouped.get(listing.localInventoryId) ?? [];
      current.push(listing);
      grouped.set(listing.localInventoryId, current);
    }
    return grouped;
  }, [data]);

  const localItems = useMemo(() => {
    const tokens = normalizedTokens(search);
    return (data?.items ?? []).filter((item) => {
      const listings = listingsByLocalId.get(item.localInventoryId) ?? [];
      if (listingFilter === "listed" && listings.length === 0) return false;
      if (listingFilter === "unlisted" && listings.length > 0) return false;
      return matchesSearch(
        [item.displayName, ...Object.values(item.attributes)],
        tokens,
      );
    });
  }, [data, listingFilter, listingsByLocalId, search]);

  const observedListings = useMemo(() => {
    const tokens = normalizedTokens(search);
    return (data?.listings ?? []).filter((listing) =>
      matchesSearch(
        [
          listing.descriptor.connectionLabel,
          listing.item.displayName,
          ...Object.values(listing.item.attributes),
        ],
        tokens,
      ),
    );
  }, [data, search]);

  return (
    <main class="page">
      <PageHeader
        title="Inventory"
        description="Manage local stock and optional listing replenishment"
        actions={
          <Button
            busy={loading}
            onClick={() => void load(view === "marketplace")}
          >
            {view === "marketplace"
              ? "Refresh listings"
              : "Refresh local stock"}
          </Button>
        }
      />
      <div class="page-body inventory-layout">
        <Notice tone="info">
          Local quantity edits do not publish stock. Auto-relisting is a
          separate opt-in setting for selected items, triggered after confirmed
          shipment.
        </Notice>
        <div class="inventory-tabs-bar">
          <div
            class="segmented inventory-tabs"
            role="tablist"
            aria-label="Inventory lists"
          >
            <button
              type="button"
              id="inventory-tab-local"
              role="tab"
              aria-selected={view === "local"}
              aria-controls="local-stock-panel"
              onClick={() => setView("local")}
            >
              Local stock <span>{data?.items.length ?? 0}</span>
            </button>
            <button
              type="button"
              id="inventory-tab-marketplace"
              role="tab"
              aria-selected={view === "marketplace"}
              aria-controls="marketplace-listings-panel"
              disabled={loading}
              onClick={() => {
                setView("marketplace");
                if (!allLoaded) void load(true);
              }}
            >
              Marketplace listings{" "}
              {allLoaded ? <span>{data?.listings.length ?? 0}</span> : null}
            </button>
          </div>
        </div>
        {error === "" ? null : <Notice tone="danger">{error}</Notice>}
        {data?.issues.map((issue) => (
          <Notice key={`${issue.connectionId}:${issue.code}`} tone="warning">
            {issue.connectionId} inventory is unavailable ({issue.code}). Local
            stock is still available.
          </Notice>
        ))}
        <div class="toolbar">
          <Button onClick={() => setAuditOpen(true)}>
            Audit listing quantities
          </Button>
          {view === "local" ? (
            <Button busy={loading} onClick={() => void load(true)}>
              {allLoaded ? "Refresh all listings" : "Load all listings"}
            </Button>
          ) : null}
          {view === "local" ? (
            <Field label="Listing status">
              <select
                value={listingFilter}
                disabled={!allLoaded || data?.issues.length !== 0}
                onChange={(event) =>
                  setListingFilter(
                    event.currentTarget.value as "all" | "unlisted" | "listed",
                  )
                }
              >
                <option value="all">All local stock</option>
                <option value="unlisted">No matched listing</option>
                <option value="listed">Matched listing</option>
              </select>
            </Field>
          ) : null}
          <Field label="Search inventory">
            <input
              type="search"
              value={search}
              placeholder="Name, set, condition, language…"
              onInput={(event) => setSearch(event.currentTarget.value)}
            />
          </Field>
          {view === "marketplace" ? (
            <Button tone="quiet" busy={importBusy} onClick={openImport}>
              Import marketplace stock
            </Button>
          ) : null}
        </div>
        {importOpen || importMessage === "" ? null : (
          <Notice>{importMessage}</Notice>
        )}
        {view === "local" ? (
          <section
            id="local-stock-panel"
            role="tabpanel"
            aria-labelledby="inventory-tab-local"
            class="inventory-list-panel"
          >
            <h2>Local stock</h2>
            {loading && data === null ? (
              <Spinner label="Loading local inventory" />
            ) : data !== null && localItems.length === 0 ? (
              <EmptyState
                title={
                  search.trim() === "" && listingFilter === "all"
                    ? "No local inventory yet"
                    : "No local inventory matches these filters"
                }
                detail="Use Add inventory to record stock. A marketplace listing is not required."
              />
            ) : (
              <div class="data-region inventory-table-region local-inventory-table-region">
                <table class="data-table local-inventory-table local-stock-table">
                  <thead>
                    <tr>
                      <th>Item</th>
                      <th>Variant</th>
                      <th>On hand</th>
                      <th>Observed listings</th>
                      <th>Your listing price</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {localItems.map((item) => (
                      <LocalInventoryRow
                        key={item.localInventoryId}
                        item={item}
                        listings={
                          listingsByLocalId.get(item.localInventoryId) ?? []
                        }
                        checked={
                          checked.has(item.localInventoryId) ||
                          (allLoaded && data?.issues.length === 0)
                        }
                        onSaved={updateItem}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        ) : null}
        {view === "marketplace" ? (
          <section
            id="marketplace-listings-panel"
            role="tabpanel"
            aria-labelledby="inventory-tab-marketplace"
            class="inventory-list-panel"
          >
            <h2>Marketplace observations</h2>
            <p>
              These quantities are reported by providers and do not overwrite
              local stock.
            </p>
            {loading && !allLoaded ? (
              <Spinner label="Loading marketplace listings" />
            ) : !allLoaded ? null : data !== null &&
              observedListings.length === 0 ? (
              <EmptyState
                title="No marketplace listings observed"
                detail="Unlisted local stock remains fully usable."
              />
            ) : (
              <div class="data-region inventory-table-region local-inventory-table-region">
                <table class="data-table local-inventory-table marketplace-listings-table">
                  <thead>
                    <tr>
                      <th>Connection</th>
                      <th>Item</th>
                      <th>Variant</th>
                      <th>Listed quantity</th>
                      <th>Price</th>
                      <th>Local match</th>
                    </tr>
                  </thead>
                  <tbody>
                    {observedListings.map((listing) => (
                      <tr
                        key={`${listing.descriptor.connectionId}/${listing.item.inventoryKey}`}
                      >
                        <td>
                          <strong>{listing.descriptor.connectionLabel}</strong>
                          <small>{listing.descriptor.connectionId}</small>
                        </td>
                        <td>
                          <strong>{listing.item.displayName}</strong>
                        </td>
                        <td>{variantLabel(listing.item)}</td>
                        <td>{listing.item.quantity}</td>
                        <td>{money(listing.item.price)}</td>
                        <td>
                          {listing.localInventoryId === undefined
                            ? "Unmatched"
                            : "Matched"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        ) : null}
      </div>
      {auditOpen ? (
        <InventoryAudit onClose={() => setAuditOpen(false)} />
      ) : null}
      {importOpen ? (
        <div class="dialog-backdrop" role="presentation">
          <div
            class="dialog inventory-import-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="inventory-import-title"
          >
            <div class="dialog__header">
              <div>
                <h2 id="inventory-import-title">Import marketplace stock</h2>
                <small>One-time setup tool</small>
              </div>
              <Button
                tone="quiet"
                disabled={importBusy}
                onClick={() => setImportOpen(false)}
              >
                Close
              </Button>
            </div>
            <div class="dialog__body inventory-import-dialog__body">
              <p>
                Review unlinked marketplace listings before initializing local
                stock. Cross-listed quantities use the highest observed value;
                existing local quantities are preserved.
              </p>
              {importPreview === null ? (
                importBusy ? (
                  <Spinner label="Reviewing marketplace stock" />
                ) : (
                  <>
                    {importMessage === "" ? null : (
                      <Notice tone="danger">{importMessage}</Notice>
                    )}
                    <Button onClick={() => void reviewImport()}>
                      Try again
                    </Button>
                  </>
                )
              ) : (
                <>
                  <p>
                    {importPreview.candidates.length} item
                    {importPreview.candidates.length === 1 ? "" : "s"} ready to
                    import; {importPreview.alreadyLinkedCount} already linked.
                  </p>
                  {importPreview.issues.map((issue) => (
                    <Notice
                      key={`import:${issue.connectionId}:${issue.code}`}
                      tone="warning"
                    >
                      {issue.connectionId} could not be included ({issue.code}).
                    </Notice>
                  ))}
                  {importPreview.skippedWithoutExactIdentityCount ===
                  0 ? null : (
                    <Notice tone="warning">
                      {importPreview.skippedWithoutExactIdentityCount} positive
                      listing
                      {importPreview.skippedWithoutExactIdentityCount === 1
                        ? " was"
                        : "s were"}{" "}
                      skipped because no exact variant identity was available.
                    </Notice>
                  )}
                  {importPreview.conflictingIdentityCount === 0 ? null : (
                    <Notice tone="warning">
                      {importPreview.conflictingIdentityCount} identity group
                      {importPreview.conflictingIdentityCount === 1
                        ? " was"
                        : "s were"}{" "}
                      skipped because it mapped to conflicting local items.
                    </Notice>
                  )}
                  {importPreview.candidates.length === 0 ? (
                    <EmptyState
                      title="No missing marketplace stock"
                      detail="Every eligible exact listing is already linked or has zero quantity."
                    />
                  ) : (
                    <div class="data-region inventory-import-table-region">
                      <table class="data-table local-inventory-table inventory-import-table">
                        <thead>
                          <tr>
                            <th>Item</th>
                            <th>Import quantity</th>
                            <th>Observed quantities</th>
                            <th>Safety</th>
                          </tr>
                        </thead>
                        <tbody>
                          {importPreview.candidates.map((candidate) => (
                            <tr key={candidate.candidateKey}>
                              <td>
                                <strong>{candidate.displayName}</strong>
                                <small>
                                  {attributeVariantLabel(candidate.attributes)}
                                </small>
                              </td>
                              <td>{candidate.suggestedOnHand}</td>
                              <td>
                                {candidate.observations
                                  .map(
                                    (observation) =>
                                      `${observation.connectionLabel}: ${String(observation.quantity)}`,
                                  )
                                  .join(" · ")}
                              </td>
                              <td>
                                {candidate.crossListed
                                  ? "Cross-listed; using highest quantity"
                                  : "Single connection"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}
            </div>
            <div class="dialog__footer">
              <Button
                disabled={importBusy}
                onClick={() => setImportOpen(false)}
              >
                Cancel
              </Button>
              {importPreview === null ? null : (
                <Button
                  tone="primary"
                  busy={importBusy}
                  disabled={importPreview.candidates.length === 0}
                  onClick={() => void confirmImport()}
                >
                  Import missing stock
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </main>
  );
}

function LocalInventoryRow({
  item,
  listings,
  checked,
  onSaved,
}: {
  readonly item: LocalInventoryItem;
  readonly listings: readonly MarketplaceInventoryObservation[];
  readonly checked: boolean;
  readonly onSaved: (
    item: LocalInventoryItem,
    listings?: readonly MarketplaceInventoryObservation[],
  ) => void;
}) {
  const [autoOpen, setAutoOpen] = useState(false);
  const [delistPreview, setDelistPreview] = useState<Awaited<
    ReturnType<typeof uiApi.previewInventoryDelisting>
  > | null>(null);
  const [quantity, setQuantity] = useState(String(item.onHand));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const connectionCount = new Set(
    listings.map((listing) => listing.descriptor.connectionId),
  ).size;

  useLayoutEffect(() => setQuantity(String(item.onHand)), [item.onHand]);

  async function checkListing() {
    setBusy(true);
    setMessage("");
    try {
      const result = await uiApi.itemListings(item.localInventoryId);
      const [updated] = result.items;
      if (
        result.issues.length > 0 ||
        updated?.localInventoryId !== item.localInventoryId
      )
        throw new Error(
          "Could not verify this item's listings on every marketplace.",
        );
      onSaved(updated, result.listings);
    } catch (cause) {
      setMessage(errorMessage(cause, "Listings could not be checked."));
    } finally {
      setBusy(false);
    }
  }

  async function reviewDelist() {
    setBusy(true);
    setMessage("");
    try {
      setDelistPreview(
        await uiApi.previewInventoryDelisting(item.localInventoryId),
      );
    } catch (cause) {
      setMessage(errorMessage(cause, "This card could not be reviewed."));
    } finally {
      setBusy(false);
    }
  }

  async function openAutoRelist() {
    if (!checked) await checkListing();
    setAutoOpen(true);
  }

  async function confirmDelist() {
    if (delistPreview === null || busy) return;
    setBusy(true);
    try {
      const result = await uiApi.confirmInventoryDelisting(
        item.localInventoryId,
        delistPreview.id,
      );
      setQuantity("0");
      onSaved(result.item, []);
      setMessage("Card delisted and local stock emptied.");
    } catch (cause) {
      setMessage(
        errorMessage(
          cause,
          "Delisting could not be verified. Refresh and review before trying again.",
        ),
      );
    } finally {
      setDelistPreview(null);
      setBusy(false);
    }
  }

  async function save(event: Event) {
    event.preventDefault();
    const parsed = Number(quantity);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      setMessage("Enter a non-negative whole-number quantity.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const result = await uiApi.setLocalInventoryQuantity(
        item.localInventoryId,
        parsed,
      );
      setMessage("Local stock saved.");
      onSaved(result.item);
    } catch (cause) {
      setMessage(errorMessage(cause, "Local stock could not be updated."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <tr>
      <td>
        <strong>{item.displayName}</strong>
        <small>{item.attributes.productLine}</small>
      </td>
      <td>{localVariantLabel(item)}</td>
      <td>
        <input
          aria-label={`Local on-hand quantity for ${item.displayName}`}
          type="number"
          min="0"
          step="1"
          disabled={busy}
          value={quantity}
          onInput={(event) => setQuantity(event.currentTarget.value)}
        />
      </td>
      <td>
        {!checked && listings.length === 0 ? (
          <Button
            disabled={busy}
            tone="quiet"
            onClick={() => void checkListing()}
          >
            Check listing
          </Button>
        ) : listings.length === 0 ? (
          "Not listed"
        ) : (
          listings
            .map(
              (listing) =>
                `${listing.descriptor.connectionLabel}: ${String(listing.item.quantity)}`,
            )
            .join(" · ")
        )}
        {connectionCount > 1 ? (
          <small class="text-warning">
            Cross-listed on {connectionCount} connections; overselling is
            possible.
          </small>
        ) : null}
      </td>
      <td class="numeric">
        {listings.length === 0
          ? "—"
          : listings.map((listing) => (
              <div
                key={`${listing.descriptor.connectionId}/${listing.item.inventoryKey}`}
              >
                <strong>{money(listing.item.price)}</strong>
                <small>{listing.descriptor.connectionLabel}</small>
              </div>
            ))}
      </td>
      <td>
        <form onSubmit={(event) => void save(event)}>
          <Button type="submit" busy={busy}>
            Save local
          </Button>
          {message === "" ? null : <small>{message}</small>}
        </form>
        <Button disabled={busy} onClick={() => void openAutoRelist()}>
          Auto-relist
        </Button>
        <Button disabled={busy} onClick={() => void reviewDelist()}>
          Delist &amp; empty stock
        </Button>
        {delistPreview === null ? null : (
          <div class="dialog-backdrop">
            <div
              class="dialog"
              role="dialog"
              aria-modal="true"
              aria-label={`Delist ${item.displayName} and empty stock`}
            >
              <div class="dialog__body">
                <h2>Delist {delistPreview.displayName} and empty stock?</h2>
                <p>
                  Remove all matched listings for this card and set its local
                  quantity from {delistPreview.onHand} to 0. Other cards are
                  unaffected.
                </p>
                {delistPreview.listings.length === 0 ? (
                  <p>No live matched listings.</p>
                ) : (
                  <ul>
                    {delistPreview.listings.map((listing, index) => (
                      <li key={index}>
                        {listing.connectionLabel}: {listing.quantity} listed
                      </li>
                    ))}
                  </ul>
                )}
                <p>
                  Pending inventory jobs for this card will be canceled and
                  auto-relisting paused. Local stock is cleared only after
                  delisting is verified. Unmatched marketplace listings are not
                  removed.
                </p>
              </div>
              <div class="dialog__footer">
                <Button disabled={busy} onClick={() => setDelistPreview(null)}>
                  Cancel
                </Button>
                <Button busy={busy} onClick={() => void confirmDelist()}>
                  Confirm delist &amp; empty stock
                </Button>
              </div>
            </div>
          </div>
        )}
        {autoOpen ? (
          <div class="dialog-backdrop">
            <div
              class="dialog"
              role="dialog"
              aria-modal="true"
              aria-label={`Auto-relist ${item.displayName}`}
            >
              <div class="dialog__body">
                <ReplenishmentPanel
                  item={item}
                  listingPrices={Object.fromEntries(
                    listings.flatMap((listing) =>
                      listing.item.price === undefined
                        ? []
                        : [
                            [
                              listing.descriptor.connectionId,
                              listing.item.price.minorUnits / 100,
                            ],
                          ],
                    ),
                  )}
                  onClose={(listingSubmitted) => {
                    setAutoOpen(false);
                    if (listingSubmitted) void checkListing();
                  }}
                />
              </div>
            </div>
          </div>
        ) : null}
      </td>
    </tr>
  );
}

function matchesSearch(
  values: readonly string[],
  tokens: readonly string[],
): boolean {
  const haystack = values.join(" ").toLocaleLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function localVariantLabel(item: LocalInventoryItem): string {
  return attributeVariantLabel(item.attributes);
}

function variantLabel(item: InventoryItem): string {
  return attributeVariantLabel(item.attributes);
}

function attributeVariantLabel(
  attributes: Readonly<Record<string, string>>,
): string {
  return [
    attributes.set,
    attributes.number,
    attributes.condition,
    attributes.printing ?? attributes.finish,
    attributes.language,
    attributes.channel,
  ]
    .filter((value): value is string => value !== undefined && value !== "")
    .join(" · ");
}
