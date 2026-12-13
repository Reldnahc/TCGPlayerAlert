import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type { ShipmentTagDetector } from "../src/background-april-tag-detector.js";
import {
  BackgroundShipmentScanner,
  type ShipmentScanCue,
  type ShipmentTagResolver,
} from "../src/background-shipment-scanner.js";
import type {
  CameraCaptureAdapter,
  CameraFrame,
} from "../src/camera-capture.js";
import type { ShipmentScannerConfig } from "../src/config.js";
import type { Logger } from "../src/logger.js";

const settings: ShipmentScannerConfig = {
  enabled: true,
  automaticallyMarkShipped: true,
  soundEnabled: false,
  camera: { enabled: true, deviceId: "synthetic-camera" },
  stateFile: ".data/synthetic-scans.json",
};

const frame: CameraFrame = {
  width: 2,
  height: 2,
  grayscale: new Uint8Array(4),
};

const logger: Logger = { info: vi.fn(), error: vi.fn() };

describe("background shipment scanner", () => {
  it("confirms five frames and resolves the tag without a browser", async () => {
    const scan = vi.fn().mockResolvedValue({
      state: "already-processed",
      tagId: 7,
      orderNumber: "SYNTHETIC-ORDER",
    });
    const scanner = new BackgroundShipmentScanner({
      settings: () => Promise.resolve(settings),
      camera: new SyntheticCamera(5),
      detector: new SyntheticDetector(7),
      scanner: resolver(scan),
      logger,
    });
    const controller = new AbortController();
    const running = scanner.run(controller.signal);

    await waitUntil(() => scan.mock.calls.length === 1);
    expect(scanner.cameraStatus()).toMatchObject({
      state: "running",
      latchedTagId: 7,
      lastResult: { state: "already-processed", tagId: 7 },
    });

    controller.abort();
    await running;
  });

  it("pauses a review-mode camera after one exact match", async () => {
    const reviewSettings = {
      ...settings,
      automaticallyMarkShipped: false,
    };
    const scan = vi.fn().mockResolvedValue({
      state: "matched",
      tagId: 18,
      order: syntheticOrder,
    });
    const detector = new SyntheticDetector(18);
    const cue: ShipmentScanCue = { play: vi.fn(), failure: vi.fn() };
    const scanner = new BackgroundShipmentScanner({
      settings: () => Promise.resolve(reviewSettings),
      camera: new SyntheticCamera(12),
      detector,
      scanner: resolver(scan),
      logger,
      cue,
    });
    const controller = new AbortController();
    const running = scanner.run(controller.signal);

    await waitUntil(
      () => scanner.cameraStatus().state === "waiting-for-review",
    );
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    expect(scan).toHaveBeenCalledOnce();
    expect(detector.calls).toBe(5);

    controller.abort();
    await running;
  });

  it("keeps only the newest waiting frame and updates previews while detection is blocked", async () => {
    const camera = new ManualCamera();
    const gate = deferred();
    const seen: number[] = [];
    const detector: ShipmentTagDetector = {
      async detect(input) {
        seen.push(Number(input.grayscale[0]));
        if (seen.length === 1) await gate.promise;
        return [{ tagId: 7, hammingDistance: 0, corners: [] }];
      },
      close: () => gate.resolve(),
    };
    const scan = vi.fn().mockResolvedValue({ state: "no-match", tagId: 7 });
    let time = Date.parse("2026-08-10T12:00:00.000Z");
    const scanner = new BackgroundShipmentScanner({
      settings: () => Promise.resolve(settings),
      camera,
      detector,
      scanner: resolver(scan),
      logger,
      now: () => new Date(time),
      previewEncoder: (input) => Promise.resolve(input.grayscale),
    });
    const controller = new AbortController();
    const running = scanner.run(controller.signal);
    try {
      for (let n = 1; n <= 21; n++) {
        time += 100;
        await camera.show(n);
      }
      expect(seen).toEqual([1]);
      expect(scanner.cameraStatus().lastFrameAt).toBe(
        new Date(time).toISOString(),
      );
      expect((await scanner.cameraPreview())?.bytes[0]).toBe(21);
      gate.resolve();
      await nextTurn();
      expect(seen).toEqual([1, 21]);
      expect(scanner.cameraStatus().consensus.matchingReads).toBe(2);
      await camera.show(22, 2);
      expect(scan).not.toHaveBeenCalled();
      await camera.show(23);
      expect(scan).toHaveBeenCalledOnce();
    } finally {
      controller.abort();
      await running;
    }
  });

  it("continues detecting during a slow shipment without queuing stale parcels or repeating a tag", async () => {
    const camera = new ManualCamera();
    const gate = deferred();
    const detect = vi.fn((input: CameraFrame) => {
      const tagId = Number(input.grayscale[0]);
      return Promise.resolve(
        tagId === 0 ? [] : [{ tagId, hammingDistance: 0, corners: [] }],
      );
    });
    const scan = vi.fn(async (tagId: number) => {
      await gate.promise;
      return { state: "no-match" as const, tagId };
    });
    const scanner = new BackgroundShipmentScanner({
      settings: () => Promise.resolve(settings),
      camera,
      detector: { detect, close: vi.fn() },
      scanner: resolver(scan),
      logger,
    });
    const controller = new AbortController();
    const running = scanner.run(controller.signal);
    try {
      await camera.show(7, 5);
      expect(scan).toHaveBeenCalledOnce();
      await camera.show(7, 6);
      await camera.show(18, 6);
      expect(detect).toHaveBeenCalledTimes(17);
      expect(scanner.cameraStatus()).toMatchObject({
        state: "processing",
        latchedTagId: 7,
      });
      expect(scan).toHaveBeenCalledOnce();
      gate.resolve();
      await nextTurn();
      expect(scanner.cameraStatus().state).toBe("running");
      await camera.show(7, 5);
      await camera.show(18, 4);
      expect(scan).toHaveBeenCalledOnce();
      await camera.show(18);
      expect(scan.mock.calls.map(([tagId]) => tagId)).toEqual([7, 18]);
      await camera.show(0, 4);
      expect(scanner.cameraStatus().latchedTagId).toBe(18);
      await camera.show(0);
      expect(scanner.cameraStatus().latchedTagId).toBeUndefined();
      await camera.show(18, 5);
      expect(scan).toHaveBeenCalledTimes(3);
    } finally {
      gate.resolve();
      controller.abort();
      await running;
    }
  });

  it("checks the local tag set only for corrected reads and never confirms an unknown correction", async () => {
    const camera = new ManualCamera();
    const scan = vi.fn().mockResolvedValue({ state: "no-match", tagId: 18 });
    const service = resolver(scan);
    const status = vi.spyOn(service, "status");
    const scanner = new BackgroundShipmentScanner({
      settings: () => Promise.resolve(settings),
      camera,
      detector: {
        detect: (input) => {
          const tagId = Number(input.grayscale[0]);
          return Promise.resolve([
            { tagId, hammingDistance: tagId === 7 ? 0 : 1, corners: [] },
          ]);
        },
        close: vi.fn(),
      },
      scanner: service,
      logger,
    });
    const controller = new AbortController();
    const running = scanner.run(controller.signal);
    try {
      await camera.show(7, 3);
      expect(status).not.toHaveBeenCalled();
      await camera.show(29, 5);
      expect(scan).not.toHaveBeenCalled();
      await camera.show(18, 5);
      expect(status).toHaveBeenCalledOnce();
      expect(scan).toHaveBeenCalledExactlyOnceWith(18, expect.any(AbortSignal));
    } finally {
      controller.abort();
      await running;
    }
  });

  it("drops pending work when the camera stops during detection", async () => {
    const camera = new ManualCamera();
    const gate = deferred();
    const detect = vi.fn(async () => {
      await gate.promise;
      return [{ tagId: 7, hammingDistance: 0, corners: [] }];
    });
    const close = vi.fn(() => gate.resolve());
    const scan = vi.fn();
    const scanner = new BackgroundShipmentScanner({
      settings: () => Promise.resolve(settings),
      camera,
      detector: { detect, close },
      scanner: resolver(scan),
      logger,
    });
    const controller = new AbortController();
    const running = scanner.run(controller.signal);
    try {
      await camera.show(7, 6);
    } finally {
      controller.abort();
      await running;
    }
    expect(close).toHaveBeenCalledOnce();
    expect(detect).toHaveBeenCalledOnce();
    expect(scan).not.toHaveBeenCalled();
    expect(await scanner.cameraPreview()).toBeUndefined();
  });

  it("closes the stream and reports a failed detector even if no further frame arrives", async () => {
    const camera = new ManualCamera();
    const close = vi.fn();
    const scanner = new BackgroundShipmentScanner({
      settings: () => Promise.resolve(settings),
      camera,
      detector: {
        detect: () => Promise.reject(new Error("synthetic failure")),
        close,
      },
      scanner: resolver(vi.fn()),
      logger,
    });
    const controller = new AbortController();
    const running = scanner.run(controller.signal);
    try {
      await camera.show(7);
      await waitUntil(() => scanner.cameraStatus().state === "error");
      expect(close).toHaveBeenCalledOnce();
      expect(await scanner.cameraPreview()).toBeUndefined();
    } finally {
      controller.abort();
      await running;
    }
  });

  it("publishes one cached in-memory preview without giving camera ownership to the browser", async () => {
    const previewEncoder = vi.fn(() =>
      Promise.resolve(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
    );
    const scanner = new BackgroundShipmentScanner({
      settings: () => Promise.resolve(settings),
      camera: new SyntheticCamera(1),
      detector: new SyntheticDetector(7),
      scanner: resolver(vi.fn()),
      logger,
      now: () => new Date("2026-08-10T12:00:00.000Z"),
      previewEncoder,
    });
    const controller = new AbortController();
    const running = scanner.run(controller.signal);

    await waitUntil(() => scanner.cameraStatus().previewFrameAt !== undefined);
    const [first, second] = await Promise.all([
      scanner.cameraPreview(),
      scanner.cameraPreview(),
    ]);

    expect(scanner.cameraStatus().previewFrameAt).toBe(
      "2026-08-10T12:00:00.000Z",
    );
    expect(first).toEqual({
      capturedAt: "2026-08-10T12:00:00.000Z",
      mediaType: "image/jpeg",
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    });
    expect(second).toEqual(first);
    expect(previewEncoder).toHaveBeenCalledOnce();

    controller.abort();
    await running;
    expect(await scanner.cameraPreview()).toBeUndefined();
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class ManualCamera implements CameraCaptureAdapter {
  private next: ((frame: CameraFrame | undefined) => void) | undefined;

  discover() {
    return Promise.resolve({ cameras: [] });
  }

  async *frames(_settings: { readonly deviceId: string }, signal: AbortSignal) {
    const stop = () => this.next?.(undefined);
    signal.addEventListener("abort", stop);
    try {
      while (!signal.aborted) {
        const input = await new Promise<CameraFrame | undefined>((resolve) => {
          this.next = resolve;
        });
        this.next = undefined;
        if (input === undefined) return;
        yield input;
        // An adapter can reuse this storage as soon as capture advances.
        input.grayscale.fill(0);
      }
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  async show(value: number, count = 1) {
    for (let n = 0; n < count; n++) {
      await waitUntil(() => this.next !== undefined);
      this.next?.({ ...frame, grayscale: new Uint8Array(4).fill(value) });
      await nextTurn();
    }
  }
}

class SyntheticCamera implements CameraCaptureAdapter {
  constructor(private readonly count: number) {}

  discover() {
    return Promise.resolve({ cameras: [] });
  }

  async *frames(_settings: { readonly deviceId: string }, signal: AbortSignal) {
    for (let index = 0; index < this.count; index += 1) yield frame;
    await new Promise<void>((resolvePromise) => {
      if (signal.aborted) resolvePromise();
      else
        signal.addEventListener("abort", () => resolvePromise(), {
          once: true,
        });
    });
  }
}

class SyntheticDetector implements ShipmentTagDetector {
  calls = 0;

  constructor(private readonly tagId: number) {}

  detect() {
    this.calls += 1;
    return Promise.resolve([
      { tagId: this.tagId, hammingDistance: 0, corners: [] },
    ]);
  }

  close() {
    return undefined;
  }
}

const syntheticOrder = {
  orderNumber: "SYNTHETIC-ORDER",
  buyerName: "Synthetic Buyer",
  orderDate: "2026-08-07T12:00:00.000Z",
  status: "Ready to Ship",
  statusCode: "ReadyToShip",
  canMarkShipped: true,
  shippingType: "Standard",
  productAmount: 10,
  shippingAmount: 1.49,
  totalAmount: 11.49,
} as const;

function resolver(scan: ShipmentTagResolver["scan"]): ShipmentTagResolver {
  return {
    status: () =>
      Promise.resolve({
        enabled: true,
        automaticallyMarkShipped: true,
        soundEnabled: false,
        readyOrderCount: 1,
        readyTagIds: [7, 18],
        conflictingTagCount: 0,
        reviewRequiredCount: 0,
        issues: [],
      }),
    scan,
    markShipped: vi.fn(),
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error("Timed out waiting for scanner.");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
}
