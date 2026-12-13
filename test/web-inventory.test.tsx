// @vitest-environment jsdom

import { render, screen, within } from "@testing-library/preact";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { uiApi } from "../src/web/api.js";
import type { InventoryList, PricingPreview } from "../src/web/contracts.js";
import { App } from "../src/web/App.js";
import {
  baseFetch,
  json,
  requestPath,
  resetWebUiTest,
  settings,
} from "./web-ui-fixtures.js";

afterEach(resetWebUiTest);

const completedAt = "2026-08-07T12:00:00.000Z";

describe("provider-neutral inventory", () => {
  it("queues a reviewed audit correction without adding local inventory", async () => {
    vi.stubGlobal("fetch", vi.fn(inventoryFetch));
    const payload = inventoryPayload();
    const first = payload.listings[0];
    if (first === undefined) throw new Error("Missing fixture listing");
    first.item.quantity = 1;
    vi.spyOn(uiApi, "inventory").mockResolvedValue(payload);
    vi.spyOn(uiApi, "replenishment").mockResolvedValue({
      workerRunning: false,
      rules: [],
    });
    const preview = vi.spyOn(uiApi, "previewAuditRepair").mockResolvedValue({
      id: "correction",
      localInventoryId: "00000000-0000-4000-8000-000000000001",
      connectionId: "tcgplayer-main",
      displayName: "Lightning Bolt",
      onHand: 3,
      listed: 1,
      target: 3,
      addQuantity: 2,
      price: 1.99,
      fixedPrice: false,
      reservedElsewhere: 0,
      limited: false,
    });
    const queue = vi
      .spyOn(uiApi, "queueAuditRepair")
      .mockResolvedValue({ jobs: [] });
    const addLocal = vi.spyOn(uiApi, "addLocalInventory");
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Dashboard" });
    await user.click(
      screen.getByRole("link", { name: "Inventory", exact: true }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Audit listing quantities" }),
    );
    const dialog = within(
      screen.getByRole("dialog", { name: "Audit listing quantities" }),
    );
    const row = (await dialog.findByText("Lightning Bolt")).closest("tr");
    if (row === null) throw new Error("Missing row");
    await user.click(within(row).getByRole("button", { name: "List missing" }));
    const confirm = await dialog.findByRole("button", {
      name: "Queue +2 at $1.99",
    });
    expect(preview).toHaveBeenCalledWith(
      "00000000-0000-4000-8000-000000000001",
      "tcgplayer-main",
      undefined,
    );
    expect(queue).not.toHaveBeenCalled();
    await user.click(confirm);
    expect(queue).toHaveBeenCalledExactlyOnceWith(
      "00000000-0000-4000-8000-000000000001",
      "tcgplayer-main",
      "correction",
    );
    expect(await dialog.findByText(/Correction queued/)).toBeTruthy();
    expect(uiApi.inventory).toHaveBeenCalledExactlyOnceWith("tcgplayer-main");
    expect(addLocal).not.toHaveBeenCalled();
  });
  it("confirms clearing one row and updates its local quantity only on success", async () => {
    vi.stubGlobal("fetch", vi.fn(inventoryFetch));
    const payload = inventoryPayload();
    const item = payload.items[0];
    if (item === undefined) throw new Error("Missing item");
    vi.spyOn(uiApi, "inventory").mockImplementation(() =>
      Promise.resolve(payload),
    );
    const preview = vi
      .spyOn(uiApi, "previewInventoryDelisting")
      .mockResolvedValue({
        id: "review",
        localInventoryId: item.localInventoryId,
        displayName: item.displayName,
        onHand: 3,
        listings: [{ connectionLabel: "TCGplayer Store", quantity: 3 }],
      });
    const confirm = vi
      .spyOn(uiApi, "confirmInventoryDelisting")
      .mockImplementation(() => {
        item.onHand = 0;
        return Promise.resolve({ item });
      });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Dashboard" });
    await user.click(
      screen.getByRole("link", { name: "Inventory", exact: true }),
    );
    const row = (await screen.findByText("Lightning Bolt")).closest("tr");
    if (row === null) throw new Error("Missing row");
    await user.click(
      within(row).getByRole("button", { name: "Delist & empty stock" }),
    );
    let dialog = within(
      await screen.findByRole("dialog", {
        name: "Delist Lightning Bolt and empty stock",
      }),
    );
    expect(preview).toHaveBeenCalledWith(item.localInventoryId);
    expect(confirm).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(confirm).not.toHaveBeenCalled();
    await user.click(
      within(row).getByRole("button", { name: "Delist & empty stock" }),
    );
    dialog = within(
      await screen.findByRole("dialog", {
        name: "Delist Lightning Bolt and empty stock",
      }),
    );
    await user.click(
      dialog.getByRole("button", { name: "Confirm delist & empty stock" }),
    );
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      item.localInventoryId,
      "review",
    );
    expect(uiApi.inventory).not.toHaveBeenCalled();
    expect(
      await screen.findByText("Card delisted and local stock emptied."),
    ).toBeTruthy();
    expect(
      screen.getByLabelText<HTMLInputElement>(
        "Local on-hand quantity for Lightning Bolt",
      ).value,
    ).toBe("0");
    expect(
      screen.getByLabelText<HTMLInputElement>(
        "Local on-hand quantity for Unlisted Card",
      ).value,
    ).toBe("1");
  });
  it("audits fresh per-marketplace shortages and labels intentional reserves", async () => {
    vi.stubGlobal("fetch", vi.fn(inventoryFetch));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Dashboard" });
    await user.click(
      screen.getByRole("link", { name: "Inventory", exact: true }),
    );
    await screen.findByText("Lightning Bolt");
    const fresh = inventoryPayload();
    const firstItem = fresh.items[0];
    if (firstItem === undefined) throw new Error("Missing fixture item");
    firstItem.onHand = 5;
    const read = vi.spyOn(uiApi, "inventory").mockResolvedValue(fresh);
    vi.spyOn(uiApi, "replenishment").mockResolvedValue({
      workerRunning: false,
      rules: [
        {
          localInventoryId: firstItem.localInventoryId,
          connectionId: "tcgplayer-main",
          enabled: true,
          targetQuantity: 3,
          displayName: "Lightning Bolt",
          accountScope: "synthetic",
          price: 1.99,
          status: "watching",
          tickets: [],
          jobs: [],
          message: "",
        },
      ],
    });
    await user.click(
      screen.getByRole("button", { name: "Audit listing quantities" }),
    );
    const dialog = within(
      screen.getByRole("dialog", { name: "Audit listing quantities" }),
    );
    const row = (await dialog.findByText("Lightning Bolt")).closest("tr");
    if (row === null) throw new Error("Missing audit row");
    expect(read).toHaveBeenCalledExactlyOnceWith("tcgplayer-main");
    expect(
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent)
        .slice(1, 4),
    ).toEqual(["5", "3", "2"]);
    expect(within(row).getByText(/reserve may be intentional/)).toBeTruthy();
    expect(dialog.getByText("Unlisted Card")).toBeTruthy();
    await user.selectOptions(
      dialog.getByLabelText("Audit marketplace"),
      "manapool-main",
    );
    const manaRow = (await dialog.findByText("Lightning Bolt")).closest("tr");
    if (manaRow === null) throw new Error("Missing ManaPool row");
    expect(read).toHaveBeenLastCalledWith("manapool-main");
    expect(
      within(manaRow)
        .getAllByRole("cell")
        .map((cell) => cell.textContent)
        .slice(1, 4),
    ).toEqual(["5", "0", "5"]);
    await user.type(dialog.getByLabelText("Search audit"), "Lightning");
    expect(dialog.queryByText("Unlisted Card")).toBeNull();
    firstItem.onHand = 3;
    await user.selectOptions(
      dialog.getByLabelText("Audit marketplace"),
      "tcgplayer-main",
    );
    await user.click(dialog.getByRole("button", { name: "Refresh audit" }));
    await dialog.findByText(/0 items below local stock/);
    expect(dialog.queryByText("Lightning Bolt")).toBeNull();
  });

  it("does not treat a failed marketplace read as zero listed stock", async () => {
    vi.stubGlobal("fetch", vi.fn(inventoryFetch));
    const fresh = inventoryPayload();
    vi.spyOn(uiApi, "inventory").mockResolvedValue({
      ...fresh,
      listings: [],
      issues: [
        {
          connectionId: "tcgplayer-main",
          code: "PROVIDER_ERROR",
          operation: "inventory",
          retryable: true,
        },
      ],
    });
    vi.spyOn(uiApi, "replenishment").mockResolvedValue({
      workerRunning: false,
      rules: [],
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Dashboard" });
    await user.click(
      screen.getByRole("link", { name: "Inventory", exact: true }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Audit listing quantities" }),
    );
    const dialog = within(
      screen.getByRole("dialog", { name: "Audit listing quantities" }),
    );
    expect(
      await dialog.findByText(/listing quantities are unknown/),
    ).toBeTruthy();
    expect(dialog.queryByRole("table")).toBeNull();
  });

  it.each([false, true])(
    "confirms delisting from the pricing controls (fixed price: %s)",
    async (fixed) => {
      vi.stubGlobal("fetch", vi.fn(inventoryFetch));
      const profile = settings.repricingProfiles[0];
      if (profile === undefined) throw new Error("Missing profile");
      vi.spyOn(uiApi, "repricingPreview").mockResolvedValue({
        id: "preview",
        createdAt: completedAt,
        expiresAt: completedAt,
        rules: profile,
        rows: [
          {
            id: "row",
            productId: 1,
            productConditionId: 2,
            productName: "Synthetic Card",
            productLineName: "Magic",
            setName: "Synthetic Set",
            condition: "Near Mint",
            printing: "Normal",
            language: "English",
            quantity: 4,
            currentPrice: 3,
            currentShipping: 0,
            proposedPrice: fixed ? 3 : 2,
            minimumApplied: false,
            status: fixed ? "skipped" : "ready",
            queueable: !fixed,
            reason: "Synthetic pricing reason",
            removable: true,
            fixedPriceEligible: true,
            ...(fixed ? { fixedPrice: 3 } : {}),
          },
        ],
        counts: { ready: fixed ? 0 : 1, skipped: fixed ? 1 : 0, unchanged: 0 },
        totals: { listingCount: 1, totalQuantity: 4, currentListingValue: 12 },
        marketplaceSnapshot: {
          capturedAt: completedAt,
          expiresAt: completedAt,
          source: "fresh",
        },
      });
      const delist = vi.spyOn(uiApi, "queueRemoval").mockResolvedValue({
        job: {
          id: "removal",
          operation: "remove",
          status: "pending",
          createdAt: completedAt,
          updatedAt: completedAt,
          attempts: 0,
          removal: {
            productId: 1,
            productConditionId: 2,
            productName: "Synthetic Card",
            conditionId: 1,
            channelId: 0,
            categoryName: "Magic",
            currentQuantity: 4,
            price: 3,
            storePriceCustomId: null,
            reserveQuantity: 0,
          },
        },
      });
      const user = userEvent.setup();
      render(<App />);
      await screen.findByRole("heading", { name: "Dashboard" });
      await user.click(screen.getByRole("link", { name: "Repricing" }));
      await user.click(screen.getByRole("button", { name: "Update preview" }));
      await user.click(
        await screen.findByRole("button", { name: "Delist", exact: true }),
      );
      expect(
        screen.getByText("Delist all 4 from the marketplace?"),
      ).toBeTruthy();
      expect(delist).not.toHaveBeenCalled();
      await user.click(
        screen.getByRole("button", { name: "Cancel", exact: true }),
      );
      expect(delist).not.toHaveBeenCalled();
      await user.click(
        screen.getByRole("button", { name: "Delist", exact: true }),
      );
      await user.click(screen.getByRole("button", { name: "Confirm delist" }));
      expect(delist).toHaveBeenCalledExactlyOnceWith("preview", "row");
      expect(await screen.findByText("Delist queued")).toBeTruthy();
      expect(
        screen.getByLabelText<HTMLInputElement>("Select Synthetic Card")
          .disabled,
      ).toBe(true);
      expect(
        screen.getByRole<HTMLButtonElement>("button", {
          name: fixed ? "Edit fixed price" : "Set fixed price",
        }).disabled,
      ).toBe(true);
      expect(
        screen.queryByRole("button", { name: "Delist", exact: true }),
      ).toBeNull();
    },
  );

  it("lets an operator individually select a reviewed skipped price without selecting it automatically", async () => {
    vi.stubGlobal("fetch", vi.fn(inventoryFetch));
    const profile = settings.repricingProfiles[0];
    if (profile === undefined) throw new Error("Missing profile");
    vi.spyOn(uiApi, "repricingPreview").mockResolvedValue({
      id: "review-preview",
      createdAt: completedAt,
      expiresAt: completedAt,
      rules: profile,
      rows: [
        {
          id: "review-row",
          productId: 1,
          productConditionId: 2,
          productName: "Review Card",
          productLineName: "Magic",
          setName: "Synthetic Set",
          condition: "Near Mint",
          printing: "Normal",
          language: "English",
          quantity: 1,
          currentPrice: 20,
          currentShipping: 0,
          proposedPrice: 2,
          minimumApplied: false,
          status: "skipped",
          queueable: false,
          manualQueueable: true,
          reason: "Large decrease needs review",
        },
      ],
      counts: { ready: 0, unchanged: 0, skipped: 1 },
      totals: { listingCount: 1, totalQuantity: 1, currentListingValue: 20 },
      marketplaceSnapshot: {
        capturedAt: completedAt,
        expiresAt: completedAt,
        source: "fresh",
      },
    });
    const queue = vi
      .spyOn(uiApi, "queuePrices")
      .mockResolvedValue({ jobs: [] });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Dashboard" });
    await user.click(screen.getByRole("link", { name: "Repricing" }));
    await user.click(screen.getByRole("button", { name: "Update preview" }));
    const checkbox =
      await screen.findByLabelText<HTMLInputElement>("Select Review Card");
    expect(checkbox.disabled).toBe(false);
    expect(checkbox.checked).toBe(false);
    await user.click(screen.getByLabelText("Select all visible price changes"));
    expect(checkbox.checked).toBe(false);
    await user.click(checkbox);
    await user.click(screen.getByRole("button", { name: "Queue 1 selected" }));
    expect(queue).toHaveBeenCalledWith("review-preview", ["review-row"]);
  });

  it("saves fixed pricing, keeps it visible on later runs, and restores the profile", async () => {
    vi.stubGlobal("fetch", vi.fn(inventoryFetch));
    const profile = settings.repricingProfiles[0];
    if (profile === undefined) throw new Error("Missing profile");
    let fixedPrice: number | undefined;
    const repricing = vi
      .spyOn(uiApi, "repricingPreview")
      .mockImplementation(() =>
        Promise.resolve({
          id: "preview",
          createdAt: completedAt,
          expiresAt: completedAt,
          rules: profile,
          rows: [
            {
              id: "row",
              productId: 1,
              productConditionId: 2,
              productName: "Synthetic Card",
              productLineName: "Magic",
              setName: "Synthetic Set",
              condition: "Near Mint",
              printing: "Normal",
              language: "English",
              quantity: 1,
              currentPrice: 3,
              currentShipping: 0,
              proposedPrice: fixedPrice ?? 2,
              minimumApplied: false,
              status: fixedPrice === undefined ? "ready" : "skipped",
              queueable: fixedPrice === undefined,
              reason: "Synthetic pricing reason",
              fixedPriceEligible: true,
              ...(fixedPrice === undefined ? {} : { fixedPrice }),
            },
          ],
          counts: {
            ready: fixedPrice === undefined ? 1 : 0,
            skipped: fixedPrice === undefined ? 0 : 1,
            unchanged: 0,
          },
          totals: { listingCount: 1, totalQuantity: 1, currentListingValue: 3 },
          marketplaceSnapshot: {
            capturedAt: completedAt,
            expiresAt: completedAt,
            source: "fresh",
          },
        } satisfies PricingPreview),
      );
    let finishSave: (() => void) | undefined;
    const saving = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    const save = vi
      .spyOn(uiApi, "setFixedPrice")
      .mockImplementation((_preview, _row, price) => {
        fixedPrice = price ?? undefined;
        return saving.then(() => ({ jobs: [] }));
      });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Dashboard" });
    await user.click(screen.getByRole("link", { name: "Repricing" }));
    await user.click(screen.getByRole("button", { name: "Update preview" }));
    await user.click(
      await screen.findByRole("button", { name: "Set fixed price" }),
    );
    await user.click(
      screen.getByRole("button", { name: "Cancel", exact: true }),
    );
    expect(save).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Set fixed price" }));
    const input = screen.getByLabelText("Fixed price for Synthetic Card");
    await user.clear(input);
    await user.type(input, "8.25");
    await user.click(
      screen.getByRole("button", { name: "Save & queue fixed price" }),
    );
    expect(save).toHaveBeenCalledWith("preview", "row", 8.25);
    await screen.findByRole("progressbar", {
      name: "Saving pricing choice and updating preview",
    });
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Update preview" })
        .disabled,
    ).toBe(true);
    if (finishSave === undefined) throw new Error("Missing save completion");
    finishSave();

    await screen.findByRole("button", { name: "Use profile" });
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByText("Last observed")).toBeTruthy();
    expect(
      screen.getByText("Fixed target · not yet verified live"),
    ).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Update preview" })
        .disabled,
    ).toBe(false);

    expect(
      screen.getByLabelText<HTMLInputElement>("Select Synthetic Card").disabled,
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Update preview" }));
    await user.click(screen.getByLabelText("Fixed prices only"));
    expect(screen.getByText("Synthetic Card")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Use profile" }));
    expect(save).toHaveBeenLastCalledWith("preview", "row", null);
    await user.click(screen.getByLabelText("Fixed prices only"));
    await screen.findByRole("button", { name: "Set fixed price" });
    expect(
      screen.getByLabelText<HTMLInputElement>("Select Synthetic Card").disabled,
    ).toBe(false);
    expect(repricing).toHaveBeenCalledTimes(4);
    expect(repricing.mock.calls.map(([, mode]) => mode)).toEqual([
      false,
      "cache-only",
      false,
      "cache-only",
    ]);
  });

  it("derives workspaces from a ManaPool-only connection's facets", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, options?: RequestInit) => {
        const path = requestPath(input);
        if (
          path === "/api/marketplace-connections" ||
          path === "/api/marketplace-connections?refresh=1"
        ) {
          return Promise.resolve(
            json({
              connections: [
                connection(
                  "manapool-main",
                  "manapool",
                  "ManaPool",
                  "ManaPool Store",
                  ["order-pages", "inventory-reader", "inventory-mutator"],
                ),
              ],
              completedAt,
            }),
          );
        }
        if (path === "/api/auth/status") {
          return Promise.resolve(
            json({
              state: "disconnected",
              automaticRenewal: false,
              protectedStorage: true,
            }),
          );
        }
        return inventoryFetch(input, options);
      }),
    );
    render(<App />);

    await screen.findByRole("heading", { name: "Dashboard" });
    expect(screen.getByRole("link", { name: "Orders" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Scanner" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Inventory" })).toBeTruthy();
    for (const hidden of [
      "Add inventory",
      "Repricing",
      "Jobs",
      "Payments",
      "Messages",
      "Feedback",
    ]) {
      expect(screen.queryByRole("link", { name: hidden })).toBeNull();
    }
  });

  it("shows local stock and filters it independently from marketplace observations", async () => {
    vi.stubGlobal("fetch", vi.fn(inventoryFetch));
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { name: "Dashboard" });
    await user.click(screen.getByRole("link", { name: "Inventory" }));

    const localStock = screen
      .getByRole("heading", { name: "Local stock" })
      .closest("section");
    if (localStock === null) throw new Error("Missing local stock section.");
    expect(await within(localStock).findByText("Lightning Bolt")).toBeTruthy();
    expect(
      within(localStock).getByRole("columnheader", {
        name: "Your listing price",
      }),
    ).toBeTruthy();
    expect(within(localStock).queryByText("$1.99")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Load all listings" }));
    expect(await within(localStock).findByText("$1.99")).toBeTruthy();
    expect(screen.getByText("Unlisted Card")).toBeTruthy();
    expect(screen.queryByText("Booster Box")).toBeNull();
    await user.selectOptions(
      screen.getByLabelText("Listing status"),
      "unlisted",
    );
    expect(within(localStock).queryByText("Lightning Bolt")).toBeNull();
    expect(screen.getByText("Unlisted Card")).toBeTruthy();

    await user.type(screen.getByLabelText("Search inventory"), "missing");
    expect(
      screen.getByText("No local inventory matches these filters"),
    ).toBeTruthy();

    await user.clear(screen.getByLabelText("Search inventory"));
    await user.click(
      screen.getByRole("tab", { name: /Marketplace listings/u }),
    );
    expect(screen.queryByRole("heading", { name: "Local stock" })).toBeNull();
    expect(screen.getByText("Marketplace observations")).toBeTruthy();
    expect(screen.getByText("Booster Box")).toBeTruthy();
    expect(screen.queryByLabelText("Listing status")).toBeNull();
    await user.type(screen.getByLabelText("Search inventory"), "missing");
    expect(screen.getByText("No marketplace listings observed")).toBeTruthy();
  });

  it("exposes TCGplayer repricing as its own workspace", async () => {
    vi.stubGlobal("fetch", vi.fn(inventoryFetch));
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { name: "Dashboard" });
    await user.click(screen.getByRole("link", { name: "Repricing" }));

    expect(screen.getByRole("heading", { name: "Repricing" })).toBeTruthy();
    expect(screen.getByLabelText("Pricing profile")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Update preview" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Local stock" })).toBeNull();
    expect(window.location.hash).toBe("#repricing");
  });

  it("opens and edits local stock without marketplace reads and checks just one listing on request", async () => {
    const fetchMock = vi.fn(inventoryFetch);
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { name: "Dashboard" });
    await user.click(screen.getByRole("link", { name: "Inventory" }));
    const localStock = screen
      .getByRole("heading", { name: "Local stock" })
      .closest("section");
    if (localStock === null) throw new Error("Missing local stock section.");
    const item = await within(localStock).findByText("Lightning Bolt");
    const row = item.closest("tr");
    if (row === null) throw new Error("Missing local inventory row.");
    const quantity = within(row).getByLabelText(
      "Local on-hand quantity for Lightning Bolt",
    );
    await user.clear(quantity);
    await user.type(quantity, "5");
    await user.click(within(row).getByRole("button", { name: "Save local" }));

    expect(await within(row).findByText("Local stock saved.")).toBeTruthy();
    const mutation = fetchMock.mock.calls.find(
      ([input]) =>
        requestPath(input) ===
        "/api/local-inventory/items/00000000-0000-4000-8000-000000000001",
    );
    expect(mutation?.[1]).toEqual(
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ onHand: 5 }),
      }),
    );
    expect(
      fetchMock.mock.calls.filter(
        ([input]) => requestPath(input) === "/api/inventory",
      ),
    ).toHaveLength(0);
    expect((quantity as HTMLInputElement).value).toBe("5");
    await user.click(
      within(row).getByRole("button", { name: "Check listing" }),
    );
    expect(await within(row).findByText("$1.99")).toBeTruthy();
    vi.spyOn(uiApi, "replenishment").mockResolvedValue({
      connectionId: "tcgplayer-main",
      workerRunning: true,
      rules: [],
    });
    await user.click(within(row).getByRole("button", { name: "Auto-relist" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Auto-relist Lightning Bolt",
    });
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(
      fetchMock.mock.calls
        .map(([input]) => requestPath(input))
        .filter((path) => path.startsWith("/api/inventory")),
    ).toEqual([
      "/api/inventory?localOnly=true",
      "/api/inventory?localInventoryId=00000000-0000-4000-8000-000000000001",
    ]);
  });

  it("keeps a partial provider failure visible without hiding good data", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, options?: RequestInit) => {
        if (requestPath(input) === "/api/inventory") {
          const payload = inventoryPayload();
          return Promise.resolve(
            json({
              ...payload,
              listings: payload.listings.filter(
                (listing) =>
                  listing.descriptor.connectionId === "tcgplayer-main",
              ),
              issues: [
                {
                  connectionId: "manapool-main",
                  operation: "inventory",
                  code: "PROVIDER_UNAVAILABLE",
                  retryable: true,
                },
              ],
            }),
          );
        }
        return inventoryFetch(input, options);
      }),
    );
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Dashboard" });
    await user.click(screen.getByRole("link", { name: "Inventory" }));

    const localStock = screen
      .getByRole("heading", { name: "Local stock" })
      .closest("section");
    if (localStock === null) throw new Error("Missing local stock section.");
    expect(await within(localStock).findByText("Lightning Bolt")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Load all listings" }));
    expect(
      await screen.findByText(/manapool-main inventory is unavailable/u),
    ).toBeTruthy();
  });

  it("reviews and confirms a conservative one-time marketplace import", async () => {
    const fetchMock = vi.fn(
      (input: RequestInfo | URL, options?: RequestInit) => {
        const path = requestPath(input);
        if (path === "/api/local-inventory/import-preview") {
          return Promise.resolve(json(importPreviewPayload()));
        }
        if (
          path === "/api/local-inventory/import" &&
          options?.method === "POST"
        ) {
          return Promise.resolve(
            json({
              createdCount: 1,
              createdItems: [inventoryPayload().items[1]],
              preview: importPreviewPayload(),
              workspace: inventoryPayload(),
            }),
          );
        }
        return inventoryFetch(input, options);
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Dashboard" });
    await user.click(screen.getByRole("link", { name: "Inventory" }));
    await user.click(
      screen.getByRole("tab", { name: /Marketplace listings/u }),
    );

    await user.click(
      screen.getByRole("button", { name: "Import marketplace stock" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Import marketplace stock" }),
    ).toBeTruthy();
    expect(await screen.findByText("Cross-listed Card")).toBeTruthy();
    expect(
      screen.getByText("Cross-listed; using highest quantity"),
    ).toBeTruthy();
    expect(screen.getByText("First store: 4 · Second store: 2")).toBeTruthy();
    await user.click(
      screen.getByRole("button", { name: "Import missing stock" }),
    );

    expect(
      await screen.findByText(
        "Imported 1 local stock item. No marketplace was changed.",
      ),
    ).toBeTruthy();
    const request = fetchMock.mock.calls.find(
      ([input]) => requestPath(input) === "/api/local-inventory/import",
    );
    expect(request?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ confirmation: "IMPORT_MARKETPLACE_STOCK" }),
    });
    expect(
      fetchMock.mock.calls.filter(
        ([input]) => requestPath(input) === "/api/inventory",
      ),
    ).toHaveLength(1);
  });
});

function importPreviewPayload() {
  return {
    candidates: [
      {
        candidateKey: '["shared.sku","42","exact-variant"]',
        displayName: "Cross-listed Card",
        suggestedOnHand: 4,
        catalogIdentities: [
          {
            namespace: "shared.sku",
            value: "42",
            precision: "exact-variant",
          },
        ],
        attributes: { set: "Synthetic Set", condition: "Near Mint" },
        observations: [
          {
            connectionId: "first-main",
            connectionLabel: "First store",
            inventoryKey: "first-listing",
            quantity: 4,
          },
          {
            connectionId: "second-main",
            connectionLabel: "Second store",
            inventoryKey: "second-listing",
            quantity: 2,
          },
        ],
        crossListed: true,
      },
    ],
    alreadyLinkedCount: 1,
    skippedWithoutExactIdentityCount: 0,
    skippedZeroQuantityCount: 0,
    conflictingIdentityCount: 0,
    issues: [],
    completedAt,
  };
}

function inventoryFetch(
  input: RequestInfo | URL,
  options?: RequestInit,
): Promise<Response> {
  const path = requestPath(input);
  if (
    path === "/api/marketplace-connections" ||
    path === "/api/marketplace-connections?refresh=1"
  ) {
    return Promise.resolve(json(connectionPayload()));
  }
  if (path === "/api/inventory?localOnly=true") {
    return Promise.resolve(json({ ...inventoryPayload(), listings: [] }));
  }
  if (
    path ===
    "/api/inventory?localInventoryId=00000000-0000-4000-8000-000000000001"
  ) {
    const data = inventoryPayload();
    return Promise.resolve(
      json({
        ...data,
        items: [{ ...data.items[0], onHand: 5 }],
        listings: [data.listings[0]],
      }),
    );
  }
  if (path === "/api/inventory") {
    return Promise.resolve(json(inventoryPayload()));
  }
  if (
    path ===
      "/api/local-inventory/items/00000000-0000-4000-8000-000000000001" &&
    options?.method === "PUT"
  ) {
    return Promise.resolve(
      json({
        item: {
          ...inventoryPayload().items[0],
          onHand: 5,
          updatedAt: completedAt,
        },
      }),
    );
  }
  return baseFetch(input, options);
}

function connectionPayload() {
  return {
    connections: [
      connection(
        "tcgplayer-main",
        "tcgplayer",
        "TCGplayer",
        "TCGplayer Store",
        [
          "order-pages",
          "inventory-reader",
          "inventory-mutator",
          "repricing",
          "inventory-additions",
        ],
      ),
      connection("manapool-main", "manapool", "ManaPool", "ManaPool Store", [
        "order-pages",
        "inventory-reader",
        "inventory-mutator",
      ]),
    ],
    completedAt,
  };
}

function connection(
  connectionId: string,
  providerId: string,
  providerLabel: string,
  connectionLabel: string,
  supportedFacets: readonly string[],
) {
  return {
    descriptor: {
      connectionId,
      providerId,
      providerLabel,
      connectionLabel,
    },
    enabled: true,
    supportedFacets,
    health: { state: "connected", checkedAt: completedAt },
  };
}

function inventoryPayload() {
  const connections = connectionPayload().connections;
  const tcgplayer = connections[0];
  const manapool = connections[1];
  if (tcgplayer === undefined || manapool === undefined) {
    throw new Error("Expected two synthetic marketplace connections.");
  }
  return {
    items: [
      {
        localInventoryId: "00000000-0000-4000-8000-000000000001",
        displayName: "Lightning Bolt",
        onHand: 3,
        catalogIdentities: [
          {
            namespace: "tcgplayer.sku",
            value: "101",
            precision: "exact-variant",
          },
        ],
        attributes: {
          productLine: "Magic: The Gathering",
          set: "Masters",
          condition: "Near Mint",
        },
        createdAt: completedAt,
        updatedAt: completedAt,
      },
      {
        localInventoryId: "00000000-0000-4000-8000-000000000002",
        displayName: "Unlisted Card",
        onHand: 1,
        catalogIdentities: [
          {
            namespace: "tcgplayer.sku",
            value: "999",
            precision: "exact-variant",
          },
        ],
        attributes: { set: "Local Set", condition: "Near Mint" },
        createdAt: completedAt,
        updatedAt: completedAt,
      },
    ],
    listings: [
      {
        descriptor: tcgplayer.descriptor,
        localInventoryId: "00000000-0000-4000-8000-000000000001",
        item: {
          inventoryKey: "sku/101/channel/0",
          displayName: "Lightning Bolt",
          quantity: 3,
          price: { currency: "USD", minorUnits: 199 },
          catalogIdentities: [
            {
              namespace: "tcgplayer.sku",
              value: "101",
              precision: "exact-variant",
            },
          ],
          attributes: {
            productLine: "Magic: The Gathering",
            set: "Masters",
            condition: "Near Mint",
          },
          quantityMutation: "increase-or-clear",
          priceMutable: true,
        },
      },
      {
        descriptor: manapool.descriptor,
        item: {
          inventoryKey: "sku/MP-SKU/item/22",
          displayName: "Booster Box",
          quantity: 2,
          price: { currency: "USD", minorUnits: 11999 },
          catalogIdentities: [
            {
              namespace: "manapool.sku",
              value: "MP-SKU",
              precision: "exact-variant",
            },
          ],
          attributes: { productType: "Sealed", set: "Synthetic Set" },
          quantityMutation: "absolute",
          priceMutable: true,
        },
      },
    ],
    issues: [],
    completedAt,
  } satisfies InventoryList;
}
