import { createContext, type ComponentChildren } from "preact";
import {
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import { UiApiError, uiApi } from "../api.js";
import { parseOrderRefKey } from "../../marketplaces/identity.js";
import {
  orderActionAvailable,
  orderKey,
  type MarketplaceConnections,
  type Order,
  type OrderList,
} from "../contracts.js";
import { errorMessage } from "../utils.js";
import { useMarketplaceConnections } from "./MarketplaceConnectionsContext.js";

type Scope = "all" | "ready-to-ship";
type LoadMode = "initial" | "manual" | "automatic";

const AUTOMATIC_RECONCILIATION_RETRY_MILLISECONDS = 30_000;

interface OrdersContextValue {
  readonly lists: Readonly<Record<Scope, OrderList | null>>;
  readonly loading: Readonly<Record<Scope, boolean>>;
  readonly errors: Readonly<Record<Scope, string>>;
  readonly shipmentsPendingReconciliation: ReadonlySet<string>;
  readonly connections: MarketplaceConnections | null;
  readonly load: (scope: Scope, mode?: LoadMode) => Promise<void>;
  readonly synchronizeReadyOrders: () => Promise<void>;
  readonly reconcileAllOrders: () => Promise<void>;
  readonly completeShipment: (order: Order) => void;
}

const OrdersContext = createContext<OrdersContextValue | null>(null);

function readyList(
  list: OrderList,
  shipmentsPendingReconciliation: ReadonlySet<string> = new Set(),
): OrderList {
  return {
    ...list,
    orders: list.orders.filter(
      (order) =>
        orderActionAvailable(order, "mark-shipped") &&
        !shipmentsPendingReconciliation.has(orderKey(order)),
    ),
  };
}

function allOrdersList(
  list: OrderList,
  shipmentsPendingReconciliation: ReadonlySet<string>,
): OrderList {
  return {
    ...list,
    orders: list.orders.map((order) =>
      shipmentsPendingReconciliation.has(orderKey(order)) &&
      orderActionAvailable(order, "mark-shipped")
        ? {
            ...order,
            actions: {
              ...order.actions,
              "mark-shipped": {
                state: "unavailable" as const,
                reason: "review-required" as const,
              },
            },
          }
        : order,
    ),
  };
}

function connectionFailed(list: OrderList, key: string): boolean {
  if (list.issues.length === 0) return false;
  const { connectionId } = parseOrderRefKey(key);
  return list.issues.some((issue) => issue.connectionId === connectionId);
}

export function OrdersProvider({
  children,
}: {
  readonly children: ComponentChildren;
}) {
  const { snapshot: connections, refresh: refreshConnections } =
    useMarketplaceConnections();
  const [lists, setLists] = useState<Readonly<Record<Scope, OrderList | null>>>(
    { all: null, "ready-to-ship": null },
  );
  const [loading, setLoading] = useState<Readonly<Record<Scope, boolean>>>({
    all: false,
    "ready-to-ship": false,
  });
  const listsRef = useRef(lists);
  const loadingRef = useRef(loading);
  const readyOrderNumbersRef = useRef<ReadonlySet<string>>();
  const allOrderReconciliationsRef = useRef(new Set<string>());
  const automaticReconciliationRetryAtRef = useRef(0);
  listsRef.current = lists;
  loadingRef.current = loading;
  const [errors, setErrors] = useState<Readonly<Record<Scope, string>>>({
    all: "",
    "ready-to-ship": "",
  });
  const shipmentReconciliationsRef = useRef(new Set<string>());
  const [shipmentsPendingReconciliation, setShipmentsPendingReconciliation] =
    useState<ReadonlySet<string>>(new Set());

  const completeShipment = useCallback((order: Order) => {
    const key = orderKey(order);
    shipmentReconciliationsRef.current.add(key);
    if (listsRef.current.all !== null) {
      allOrderReconciliationsRef.current.add(key);
      automaticReconciliationRetryAtRef.current = 0;
    }
    setShipmentsPendingReconciliation(
      new Set(shipmentReconciliationsRef.current),
    );
    setLists((current) => {
      const next = {
        ...current,
        all:
          current.all === null
            ? null
            : allOrdersList(current.all, shipmentReconciliationsRef.current),
        "ready-to-ship":
          current["ready-to-ship"] === null
            ? null
            : readyList(
                current["ready-to-ship"],
                shipmentReconciliationsRef.current,
              ),
      };
      listsRef.current = next;
      return next;
    });
  }, []);

  const acceptOrderList = useCallback((scope: Scope, result: OrderList) => {
    let reconciliationsChanged = false;
    if (scope === "all") {
      for (const key of shipmentReconciliationsRef.current) {
        if (connectionFailed(result, key)) continue;
        const order = result.orders.find(
          (candidate) => orderKey(candidate) === key,
        );
        if (
          order === undefined ||
          !orderActionAvailable(order, "mark-shipped")
        ) {
          shipmentReconciliationsRef.current.delete(key);
          allOrderReconciliationsRef.current.delete(key);
          reconciliationsChanged = true;
        }
      }
    }
    if (reconciliationsChanged) {
      setShipmentsPendingReconciliation(
        new Set(shipmentReconciliationsRef.current),
      );
    }
    setLists((current) => {
      const next = {
        ...current,
        [scope]:
          scope === "ready-to-ship"
            ? readyList(result, shipmentReconciliationsRef.current)
            : allOrdersList(result, shipmentReconciliationsRef.current),
      };
      listsRef.current = next;
      return next;
    });
  }, []);

  const acceptReadyOrderList = useCallback(
    (result: OrderList | null) => {
      if (result === null) {
        readyOrderNumbersRef.current = undefined;
        setLists((current) => ({ ...current, "ready-to-ship": null }));
        return;
      }
      const previousOrderNumbers = readyOrderNumbersRef.current;
      const nextOrderNumbers = new Set(result.orders.map(orderKey));
      // A missing connection is not evidence that any of its orders shipped.
      for (const key of previousOrderNumbers ?? []) {
        if (connectionFailed(result, key)) nextOrderNumbers.add(key);
      }
      readyOrderNumbersRef.current = nextOrderNumbers;
      acceptOrderList("ready-to-ship", result);

      let changed = false;
      if (previousOrderNumbers !== undefined && listsRef.current.all !== null) {
        for (const key of previousOrderNumbers) {
          if (!nextOrderNumbers.has(key)) {
            allOrderReconciliationsRef.current.add(key);
            changed = true;
          }
        }
        for (const key of nextOrderNumbers) {
          if (!previousOrderNumbers.has(key)) {
            allOrderReconciliationsRef.current.add(key);
            changed = true;
          }
        }
      }
      if (changed) automaticReconciliationRetryAtRef.current = 0;
    },
    [acceptOrderList],
  );

  const load = useCallback(
    async (scope: Scope, mode: LoadMode = "initial") => {
      if (loadingRef.current[scope]) return;
      if (mode === "initial" && listsRef.current[scope] !== null) return;
      const started = { ...loadingRef.current, [scope]: true };
      loadingRef.current = started;
      setLoading(started);
      setErrors((current) => ({ ...current, [scope]: "" }));
      try {
        if (scope === "ready-to-ship") {
          acceptReadyOrderList(await uiApi.readyOrders());
        } else {
          if (mode === "manual") await refreshConnections();
          const result = await uiApi.orders(mode !== "initial");
          acceptOrderList(scope, result);
          const readyOrderNumbers = readyOrderNumbersRef.current;
          for (const key of allOrderReconciliationsRef.current) {
            if (connectionFailed(result, key)) continue;
            if (shipmentReconciliationsRef.current.has(key)) continue;
            const order = result.orders.find(
              (candidate) => orderKey(candidate) === key,
            );
            const expectedReady = readyOrderNumbers?.has(key) === true;
            if (
              (expectedReady &&
                order !== undefined &&
                orderActionAvailable(order, "mark-shipped")) ||
              (!expectedReady &&
                (order === undefined ||
                  !orderActionAvailable(order, "mark-shipped")))
            ) {
              allOrderReconciliationsRef.current.delete(key);
            }
          }
          if (allOrderReconciliationsRef.current.size === 0) {
            automaticReconciliationRetryAtRef.current = 0;
          }
        }
      } catch (cause) {
        if (
          cause instanceof UiApiError &&
          cause.code === "AUTHENTICATION_REQUIRED"
        ) {
          return;
        }
        setErrors((current) => ({
          ...current,
          [scope]: errorMessage(cause, "Orders could not be loaded."),
        }));
      } finally {
        const finished = { ...loadingRef.current, [scope]: false };
        loadingRef.current = finished;
        setLoading(finished);
      }
    },
    [acceptOrderList, acceptReadyOrderList, refreshConnections],
  );

  const reconcileAllOrders = useCallback(async () => {
    if (loadingRef.current.all || allOrderReconciliationsRef.current.size === 0)
      return;
    if (Date.now() < automaticReconciliationRetryAtRef.current) return;
    // One immediate read and one delayed retry per change. Keep accepted
    // shipments non-actionable if the marketplace still hasn't caught up.
    automaticReconciliationRetryAtRef.current =
      automaticReconciliationRetryAtRef.current === 0
        ? Date.now() + AUTOMATIC_RECONCILIATION_RETRY_MILLISECONDS
        : Infinity;
    await load("all", "automatic");
  }, [load]);

  const synchronizeReadyOrders = useCallback(async () => {
    if (loadingRef.current["ready-to-ship"]) return;
    const scope = "ready-to-ship" as const;
    const started = { ...loadingRef.current, [scope]: true };
    loadingRef.current = started;
    setLoading(started);
    setErrors((current) => ({ ...current, [scope]: "" }));
    try {
      const result = await uiApi.synchronizeReadyOrders();
      acceptReadyOrderList(result);
    } catch (cause) {
      if (
        cause instanceof UiApiError &&
        cause.code === "AUTHENTICATION_REQUIRED"
      ) {
        return;
      }
      setErrors((current) => ({
        ...current,
        [scope]: errorMessage(cause, "Orders could not be synchronized."),
      }));
    } finally {
      const finished = { ...loadingRef.current, [scope]: false };
      loadingRef.current = finished;
      setLoading(finished);
    }
  }, [acceptReadyOrderList]);

  const value = useMemo(
    () => ({
      lists,
      loading,
      errors,
      shipmentsPendingReconciliation,
      connections,
      load,
      reconcileAllOrders,
      synchronizeReadyOrders,
      completeShipment,
    }),
    [
      completeShipment,
      connections,
      errors,
      lists,
      load,
      loading,
      reconcileAllOrders,
      shipmentsPendingReconciliation,
      synchronizeReadyOrders,
    ],
  );
  return (
    <OrdersContext.Provider value={value}>{children}</OrdersContext.Provider>
  );
}

export function useOrders(): OrdersContextValue {
  const value = useContext(OrdersContext);
  if (value === null) throw new Error("OrdersProvider is missing.");
  return value;
}
