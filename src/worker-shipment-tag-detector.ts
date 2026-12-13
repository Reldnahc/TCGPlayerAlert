import { Worker } from "node:worker_threads";
import type { ShipmentTagDetection } from "./april-tag.js";
import type { ShipmentTagDetector } from "./background-april-tag-detector.js";
import type { CameraFrame } from "./camera-capture.js";

const DETECTION_TIMEOUT_MS = 5_000;

/** Keep synchronous WebAssembly off the thread draining the camera. */
export class WorkerShipmentTagDetector implements ShipmentTagDetector {
  private worker: Worker | undefined;
  private pending:
    | {
        readonly resolve: (value: readonly ShipmentTagDetection[]) => void;
        readonly reject: (error: Error) => void;
        readonly timeout: NodeJS.Timeout;
      }
    | undefined;

  async detect(frame: CameraFrame): Promise<readonly ShipmentTagDetection[]> {
    if (this.pending !== undefined) throw new Error("The detector is busy.");
    const worker = (this.worker ??= this.start());
    // A capture adapter may reuse its pixel buffer on the very next read.
    const grayscale = Uint8Array.from(frame.grayscale);
    return new Promise((resolve, reject) => {
      this.pending = {
        resolve,
        reject,
        timeout: setTimeout(() => this.close(), DETECTION_TIMEOUT_MS),
      };
      try {
        worker.postMessage(
          { width: frame.width, height: frame.height, grayscale },
          [grayscale.buffer],
        );
      } catch {
        this.close();
      }
    });
  }

  private start(): Worker {
    const worker = new Worker(
      new URL("./background-april-tag-worker.js", import.meta.url),
      {
        env: {},
        execArgv: [],
      },
    );
    const failed = () => {
      if (this.worker === worker) this.close();
    };
    worker.on("error", failed);
    worker.on("messageerror", failed);
    worker.on("exit", failed);
    worker.on(
      "message",
      (detections: readonly ShipmentTagDetection[] | null) => {
        if (this.worker !== worker || this.pending === undefined) return;
        if (detections === null) {
          this.close();
          return;
        }
        clearTimeout(this.pending.timeout);
        this.pending.resolve(detections);
        this.pending = undefined;
      },
    );
    return worker;
  }

  close(): void {
    if (this.pending !== undefined) {
      clearTimeout(this.pending.timeout);
      this.pending.reject(new Error("The shipment tag detector stopped."));
      this.pending = undefined;
    }
    const worker = this.worker;
    this.worker = undefined;
    if (worker !== undefined) void worker.terminate();
  }
}
