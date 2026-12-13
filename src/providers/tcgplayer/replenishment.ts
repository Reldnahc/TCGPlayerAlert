import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import type { LocalInventoryItem } from "../../local-inventory-contracts.js";
import type { TcgplayerSellerClient } from "tcgplayer-private-api";
import {
  ReplenishmentVerificationError,
  type ReplenishmentGateway,
} from "../../replenishment.js";
import type {
  InventoryAdditionExecutor,
  ReplenishmentPricingSelection,
} from "../../inventory-additions.js";
import type { MarketplaceConnectionRegistry } from "../../marketplaces/registry.js";
import type { PriceUpdateQueueStore } from "../../price-update-queue.js";
import { exactInventoryIds, readSellerSku } from "./inventory.js";
import { parseOrderDetail } from "../../marketplaces/contracts.js";
import {
  orderRefKey,
  MarketplaceValidationError,
} from "../../marketplaces/identity.js";

export function tcgplayerReplenishmentGateway(options: {
  readonly connectionId: string;
  readonly sellerKey: () => string;
  readonly client: Pick<
    TcgplayerSellerClient,
    "getCatalogProduct" | "searchMarketplaceProducts"
  >;
  readonly registry: MarketplaceConnectionRegistry;
  readonly executor: InventoryAdditionExecutor;
  readonly wait?: (milliseconds: number) => Promise<void>;
  readonly prices: Pick<PriceUpdateQueueStore, "fixedPrices">;
  readonly pricingProfiles?: ReplenishmentGateway["pricingProfiles"];
  readonly profilePrice?: (
    selection: ReplenishmentPricingSelection,
    profileId: string,
  ) => Promise<number>;
  readonly withIdleSku?: <T>(
    skuId: number,
    work: () => Promise<T>,
  ) => Promise<T>;
  readonly reservedElsewhere?: (item: LocalInventoryItem) => Promise<number>;
}): ReplenishmentGateway {
  return {
    connectionId: options.connectionId,
    accountScope: () =>
      createHash("sha256")
        .update(options.sellerKey().trim().toLowerCase())
        .digest("hex"),
    ...(options.pricingProfiles === undefined
      ? {}
      : { pricingProfiles: options.pricingProfiles }),
    async isShipped(ref) {
      if (ref.connectionId !== options.connectionId) return false;
      const detail = parseOrderDetail(
        await options.registry
          .facet(ref.connectionId, "orderDetails")
          .getOrder(ref),
      );
      return (
        orderRefKey(detail.ref) === orderRefKey(ref) &&
        (detail.lifecycle === "shipped" || detail.lifecycle === "delivered")
      );
    },
    async prepare(item, price, pricingProfileId) {
      const { productId, skuId } = exactInventoryIds(item.catalogIdentities);
      const product = await options.client.getCatalogProduct({ productId });
      const sku = product.skus.find((s) => s.productConditionId === skuId);
      if (
        product.productId !== productId ||
        sku === undefined ||
        !product.sellerListable
      )
        throw new MarketplaceValidationError("The exact SKU is not listable.");
      const sellerKey = options.sellerKey();
      const [primary, secondary] = await Promise.all(
        [0, 1].map((channelId) =>
          readSellerSku(options.client, sellerKey, productId, skuId, channelId),
        ),
      );
      const listing = primary?.listing;
      if (
        listing?.customData.customListingId !== undefined ||
        secondary !== undefined
      )
        throw new MarketplaceValidationError(
          "Custom or secondary inventory cannot auto-relist.",
        );
      const fixedPrice = (await options.prices.fixedPrices())[
        `${String(skuId)}:0`
      ];
      const quantity = listing?.quantity ?? 0;
      if (pricingProfileId !== undefined && fixedPrice === undefined) {
        if (options.profilePrice === undefined)
          throw new MarketplaceValidationError(
            "Profile pricing is unavailable.",
          );
        price = await options.profilePrice(
          {
            product,
            productConditionId: skuId,
            sellerKey,
            currentQuantity: quantity,
          },
          pricingProfileId,
        );
      }
      const proposedPrice = fixedPrice ?? price;
      const reservedQuantity = (await options.reservedElsewhere?.(item)) ?? 0;
      if (options.sellerKey() !== sellerKey)
        throw new MarketplaceValidationError(
          "The connected seller changed during preparation.",
        );
      return {
        quantity,
        price: proposedPrice,
        reservedQuantity,
        async submit(addQuantity) {
          const submit = async () => {
            const fixed = (await options.prices.fixedPrices())[
              `${String(skuId)}:0`
            ];
            if (options.sellerKey() !== sellerKey)
              throw new MarketplaceValidationError(
                "The connected seller changed before relisting.",
              );
            await options.executor.apply(
              {
                productId,
                productName: product.productName,
                productConditionId: skuId,
                conditionId: sku.conditionId,
                channelId: 0,
                categoryName: product.productLineName,
                currentQuantity: quantity,
                addQuantity,
                price: fixed ?? proposedPrice,
                storePriceCustomId: null,
                reserveQuantity: 0,
              },
              "add",
            );
            // Give indexing time even when the scoped reads return immediately.
            // Only retry the read, never the submission.
            for (const waitMs of [0, 5_000, 15_000]) {
              if (waitMs > 0) await (options.wait ?? delay)(waitMs);
              try {
                const current = await readSellerSku(
                  options.client,
                  sellerKey,
                  productId,
                  skuId,
                  0,
                );
                if (
                  options.sellerKey() === sellerKey &&
                  current?.listing.customData.customListingId === undefined &&
                  current?.listing.quantity === quantity + addQuantity
                )
                  return;
              } catch {
                // A failed verification read is not evidence that the write failed.
              }
            }
            throw new ReplenishmentVerificationError();
          };
          if (options.withIdleSku === undefined) await submit();
          else await options.withIdleSku(skuId, submit);
        },
      };
    },
  };
}
