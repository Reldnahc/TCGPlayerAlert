import { useState } from "preact/hooks";
import { masterPullListUrl, uiApi } from "../api.js";
import { OrderActions } from "../components/OrderActions.js";
import { OrderNumberLink } from "../components/OrderNumberLink.js";
import { Icon } from "../components/Icon.js";
import {
  Button,
  EmptyState,
  Field,
  Metric,
  Notice,
  PageHeader,
  Spinner,
  Toggle,
} from "../components/ui.js";
import { useOrders } from "../state/OrdersContext.js";
import { useSettings } from "../state/SettingsContext.js";
import { useToast } from "../state/ToastContext.js";
import { compactDate, dateTime, errorMessage, money } from "../utils.js";
import { orderKey, type Order } from "../contracts.js";

function sumMoney(
  orders: readonly Order[] | undefined,
  field: "subtotal" | "shipping" | "total",
) {
  if (orders === undefined || orders.length === 0) return undefined;
  const currency = orders[0]?.totals[field].currency;
  if (
    currency === undefined ||
    orders.some((order) => order.totals[field].currency !== currency)
  ) {
    return undefined;
  }
  return {
    currency,
    minorUnits: orders.reduce(
      (total, order) => total + order.totals[field].minorUnits,
      0,
    ),
  };
}

export function DashboardPage() {
  const { settings, update } = useSettings();
  const { lists, loading, errors, connections, synchronizeReadyOrders } =
    useOrders();
  const toast = useToast();
  const [address, setAddress] = useState("");
  const [printingAddress, setPrintingAddress] = useState(false);
  const list = lists["ready-to-ship"];
  const connectionLabels = new Map(
    connections?.connections.map((connection) => [
      connection.descriptor.connectionId,
      connection.descriptor.connectionLabel,
    ]) ?? [],
  );
  const totals = {
    products: sumMoney(list?.orders, "subtotal"),
    shipping: sumMoney(list?.orders, "shipping"),
    total: sumMoney(list?.orders, "total"),
  };
  const outputs = settings?.outputs ?? [];
  const addressOutput = outputs.find(
    (output) => output.type === "print-address-label",
  );

  function setOutputEnabled(actionId: string, enabled: boolean) {
    update((current) => ({
      ...current,
      outputs: current.outputs.map((output) =>
        output.actionId === actionId ? { ...output, enabled } : output,
      ),
    }));
  }

  async function printPastedAddress() {
    if (printingAddress || address.trim() === "") return;
    setPrintingAddress(true);
    try {
      await uiApi.printAddressLabel(address);
      toast.show("Address label sent to the printer.", "success");
    } catch (cause) {
      toast.show(
        errorMessage(cause, "The address label could not be printed."),
        "danger",
      );
    } finally {
      setPrintingAddress(false);
    }
  }

  return (
    <main class="page">
      <PageHeader
        title="Dashboard"
        description={
          list === null
            ? "Ready-to-ship activity and fulfillment controls"
            : `Orders updated ${dateTime(list.fetchedAt)}`
        }
        actions={
          <>
            <a class="button button--secondary" href={masterPullListUrl()}>
              <Icon name="printer" size={16} />
              <span>Master pull list</span>
            </a>
            <Button
              icon="refresh"
              busy={loading["ready-to-ship"]}
              onClick={() => void synchronizeReadyOrders()}
            >
              Sync now
            </Button>
          </>
        }
      />
      <div class="page-body">
        <div class="page-stack">
          <div class="metric-strip">
            <Metric
              label="Ready orders"
              value={String(list?.orders.length ?? 0)}
            />
            <Metric label="Products" value={money(totals.products)} />
            <Metric label="Shipping" value={money(totals.shipping)} />
            <Metric label="Order total" value={money(totals.total)} />
          </div>
          <div class="dashboard-control-grid">
            <section class="surface">
              <div class="surface__header">
                <div>
                  <h2>Automation</h2>
                  <p>
                    Quick controls use the same saved settings as the full
                    configuration.
                  </p>
                </div>
              </div>
              <div class="automation-strip">
                {outputs.map((output) => (
                  <Toggle
                    key={output.actionId}
                    label={
                      output.type === "print-address-label"
                        ? "Address labels"
                        : "Packing slips"
                    }
                    description={
                      output.enabled
                        ? `Enabled · ${output.printerName}`
                        : `Disabled · ${output.printerName}`
                    }
                    checked={output.enabled}
                    onChange={(checked) =>
                      setOutputEnabled(output.actionId, checked)
                    }
                  />
                ))}
              </div>
            </section>
            <section class="surface manual-label-tool">
              <div class="surface__header">
                <div>
                  <h2>Print an address label</h2>
                  <p>
                    {addressOutput === undefined
                      ? "Configure an address-label printer in Settings."
                      : `Uses ${addressOutput.printerName} and its saved label layout.`}
                  </p>
                </div>
              </div>
              <form
                class="manual-label-tool__form surface__body"
                onSubmit={(event) => {
                  event.preventDefault();
                  void printPastedAddress();
                }}
              >
                <Field label="Paste address">
                  <textarea
                    rows={4}
                    maxLength={1024}
                    autoComplete="off"
                    placeholder={
                      "Recipient name\nStreet address\nCity, State ZIP"
                    }
                    value={address}
                    onInput={(event) => setAddress(event.currentTarget.value)}
                  />
                </Field>
                <Button
                  type="submit"
                  tone="primary"
                  icon="printer"
                  busy={printingAddress}
                  disabled={
                    addressOutput === undefined || address.trim() === ""
                  }
                >
                  Print label
                </Button>
                <a class="button button--secondary" href="#labels">
                  Bulk labels
                </a>
              </form>
            </section>
          </div>
          {errors["ready-to-ship"] === "" ? null : (
            <Notice tone="danger">{errors["ready-to-ship"]}</Notice>
          )}
          {list?.issues.map((issue) => (
            <Notice
              key={`${issue.connectionId}:${issue.operation}`}
              tone="warning"
            >
              {connectionLabels.get(issue.connectionId) ?? issue.connectionId}{" "}
              could not load ({issue.code}).
            </Notice>
          ))}
          <section class="surface work-surface">
            <div class="surface__header">
              <div>
                <h2>Ready to ship</h2>
                <p>
                  Only authoritative orders currently eligible for shipment.
                </p>
              </div>
            </div>
            <div class="data-region data-region--embedded">
              {list === null && loading["ready-to-ship"] ? (
                <div class="empty-state">
                  <Spinner label="Loading orders" />
                </div>
              ) : list === null || list.orders.length === 0 ? (
                <EmptyState
                  title={
                    list === null
                      ? "No synchronized order snapshot yet"
                      : "No orders are ready to ship"
                  }
                  detail={
                    list === null
                      ? "Select Sync now to query every enabled marketplace connection."
                      : "Sync now to check connected providers again."
                  }
                />
              ) : (
                <table class="data-table dashboard-table">
                  <thead>
                    <tr>
                      <th>Buyer / order</th>
                      <th>Date</th>
                      <th>Shipping</th>
                      <th class="align-right">Products</th>
                      <th class="align-right">Shipping</th>
                      <th class="align-right">Total</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.orders.map((order) => (
                      <tr key={orderKey(order)}>
                        <td>
                          <span class="cell-stack">
                            <strong>{order.buyerName}</strong>
                            <small>
                              <OrderNumberLink
                                orderNumber={order.displayOrderNumber}
                                orderRef={order.ref}
                              />
                            </small>
                          </span>
                        </td>
                        <td>{compactDate(order.createdAt)}</td>
                        <td>
                          <span class="cell-stack">
                            <strong>
                              {connectionLabels.get(order.ref.connectionId) ??
                                order.ref.connectionId}
                            </strong>
                            <small>{order.shippingMethod}</small>
                          </span>
                        </td>
                        <td class="align-right numeric">
                          {money(order.totals.subtotal)}
                        </td>
                        <td class="align-right numeric">
                          {money(order.totals.shipping)}
                        </td>
                        <td class="align-right numeric">
                          <strong>{money(order.totals.total)}</strong>
                        </td>
                        <td class="cell-actions">
                          <OrderActions order={order} compact />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
