import { useEffect } from "preact/hooks";
import { useOrders } from "./state/OrdersContext.js";

const SNAPSHOT_REFRESH_MILLISECONDS = 5_000;

export function useReadyOrderSnapshotPolling(enabled = true): void {
  const { load } = useOrders();

  useEffect(() => {
    if (!enabled) return;
    const poll = () => {
      if (!document.hidden) void load("ready-to-ship", "automatic");
    };
    poll();
    const timer = window.setInterval(poll, SNAPSHOT_REFRESH_MILLISECONDS);
    document.addEventListener("visibilitychange", poll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [enabled, load]);
}
