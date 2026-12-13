import { execFile } from "node:child_process";
import type { ShipmentTagDetector } from "./background-april-tag-detector.js";
import type { CameraCaptureAdapter, CameraFrame } from "./camera-capture.js";
import { encodeCameraPreviewFrame } from "./camera-preview.js";
import type { ShipmentScannerConfig } from "./config.js";
import { safeErrorCode } from "./errors.js";
import type { Logger } from "./logger.js";
import { safeIdentifier } from "./logger.js";
import type {
  ShipmentScannerStatus,
  ShipmentScanResult,
} from "./shipment-scanner.js";
import type { ProviderOrderRef } from "./marketplaces/identity.js";
import {
  emptyShipmentTagConsensus,
  observeShipmentTagDetection,
  type ShipmentTagConsensus,
} from "./shipment-tag-consensus.js";

const SETTINGS_REFRESH_MILLISECONDS = 1_000;
const CAMERA_RETRY_MILLISECONDS = 5_000;
const READY_TAG_REFRESH_MILLISECONDS = 5_000;
const CAMERA_REARM_EMPTY_FRAMES = 5;
const CAMERA_PREVIEW_REFRESH_MILLISECONDS = 1_000;

export type BackgroundCameraState =
  | "disabled"
  | "starting"
  | "running"
  | "processing"
  | "waiting-for-review"
  | "error"
  | "unavailable";

export interface BackgroundCameraStatus {
  readonly state: BackgroundCameraState;
  readonly deviceId: string;
  readonly consensus: ShipmentTagConsensus;
  readonly latchedTagId?: number | undefined;
  readonly lastFrameAt?: string;
  readonly previewFrameAt?: string | undefined;
  readonly lastDetectionAt?: string;
  readonly lastResultAt?: string;
  readonly lastResult?: ShipmentScanResult;
  readonly issue?: string | undefined;
}

export interface ManagedShipmentScannerStatus extends ShipmentScannerStatus {
  readonly backgroundCamera: BackgroundCameraStatus;
}

export interface BackgroundCameraPreview {
  readonly capturedAt: string;
  readonly mediaType: "image/jpeg";
  readonly bytes: Uint8Array;
}

export interface ShipmentTagResolver {
  status(): Promise<ShipmentScannerStatus>;
  scan(tagId: number, signal?: AbortSignal): Promise<ShipmentScanResult>;
  markShipped(
    tagId: number,
    ref: ProviderOrderRef,
    signal?: AbortSignal,
  ): Promise<ShipmentScanResult>;
}

export interface ShipmentScanCue {
  play(result: ShipmentScanResult): void;
  failure(): void;
}

export class HostShipmentScanCue implements ShipmentScanCue {
  play(result: ShipmentScanResult): void {
    hostCue(
      result.state === "shipped" ||
        result.state === "already-processed" ||
        result.state === "matched",
    );
  }

  failure(): void {
    hostCue(false);
  }
}

export interface BackgroundShipmentScannerOptions {
  readonly settings: () => Promise<ShipmentScannerConfig>;
  readonly camera: CameraCaptureAdapter;
  readonly detector: ShipmentTagDetector;
  readonly scanner: ShipmentTagResolver;
  readonly logger: Logger;
  readonly cue?: ShipmentScanCue;
  readonly now?: () => Date;
  readonly previewEncoder?: (frame: CameraFrame) => Promise<Uint8Array>;
}

interface ActiveCapture {
  readonly key: string;
  readonly controller: AbortController;
  readonly promise: Promise<void>;
}

interface DetectionFrame {
  readonly frame: CameraFrame;
  readonly capturedAt: string;
  readonly duringScan: boolean;
}

export class BackgroundShipmentScanner {
  private readonly settings: BackgroundShipmentScannerOptions["settings"];
  private readonly camera: CameraCaptureAdapter;
  private readonly detector: ShipmentTagDetector;
  private readonly scanner: ShipmentTagResolver;
  private readonly logger: Logger;
  private readonly cue: ShipmentScanCue;
  private readonly now: () => Date;
  private readonly previewEncoder: (frame: CameraFrame) => Promise<Uint8Array>;
  private active: ActiveCapture | undefined;
  private scanInFlight: Promise<void> | undefined;
  private retryAfter = 0;
  private knownTagIds = new Set<number>();
  private knownTagIdsFetchedAt = 0;
  private emptyFrames = 0;
  private soundEnabled = false;
  private previewSampledAt = 0;
  private previewSource:
    { readonly capturedAt: string; readonly frame: CameraFrame } | undefined;
  private previewEncoding:
    | { readonly capturedAt: string; readonly promise: Promise<Uint8Array> }
    | undefined;
  private statusValue: BackgroundCameraStatus = {
    state: "disabled",
    deviceId: "",
    consensus: emptyShipmentTagConsensus(),
  };

  constructor(options: BackgroundShipmentScannerOptions) {
    this.settings = options.settings;
    this.camera = options.camera;
    this.detector = options.detector;
    this.scanner = options.scanner;
    this.logger = options.logger;
    this.cue = options.cue ?? new HostShipmentScanCue();
    this.now = options.now ?? (() => new Date());
    this.previewEncoder = options.previewEncoder ?? encodeCameraPreviewFrame;
  }

  async run(signal: AbortSignal): Promise<void> {
    try {
      while (!signal.aborted) {
        try {
          await this.reconcile(await this.settings(), signal);
        } catch (error) {
          this.logger.error("shipment-camera.settings-failed", {
            errorCode: safeErrorCode(error),
          });
          this.statusValue = {
            ...this.statusValue,
            state: "error",
            issue: "Background camera settings could not be loaded.",
          };
        }
        await wait(SETTINGS_REFRESH_MILLISECONDS, signal);
      }
    } finally {
      await this.stopCapture();
    }
  }

  async status(): Promise<ManagedShipmentScannerStatus> {
    return {
      ...(await this.scanner.status()),
      backgroundCamera: this.cameraStatus(),
    };
  }

  cameraStatus(): BackgroundCameraStatus {
    return {
      ...this.statusValue,
      consensus: { ...this.statusValue.consensus },
    };
  }

  async cameraPreview(): Promise<BackgroundCameraPreview | undefined> {
    const source = this.previewSource;
    if (source === undefined) return undefined;
    let encoding = this.previewEncoding;
    if (encoding?.capturedAt !== source.capturedAt) {
      encoding = {
        capturedAt: source.capturedAt,
        promise: this.previewEncoder(source.frame),
      };
      this.previewEncoding = encoding;
    }
    try {
      return {
        capturedAt: source.capturedAt,
        mediaType: "image/jpeg",
        bytes: await encoding.promise,
      };
    } catch (error) {
      if (this.previewEncoding === encoding) this.previewEncoding = undefined;
      throw error;
    }
  }

  async markShipped(
    tagId: number,
    ref: ProviderOrderRef,
    signal?: AbortSignal,
  ): Promise<ShipmentScanResult> {
    const result = await this.scanner.markShipped(tagId, ref, signal);
    this.recordResult(result);
    if (this.statusValue.state === "waiting-for-review") {
      this.statusValue = {
        ...this.statusValue,
        state: "running",
        issue: undefined,
      };
    }
    return result;
  }

  private async reconcile(
    settings: ShipmentScannerConfig,
    signal: AbortSignal,
  ): Promise<void> {
    this.soundEnabled = settings.soundEnabled;
    const enabled = settings.enabled && settings.camera.enabled;
    const key = `${enabled ? "on" : "off"}\0${settings.camera.deviceId}`;
    if (!enabled) {
      await this.stopCapture();
      this.clearPreview();
      this.statusValue = {
        ...this.statusValue,
        state: "disabled",
        deviceId: settings.camera.deviceId,
        consensus: emptyShipmentTagConsensus(),
        latchedTagId: undefined,
        previewFrameAt: undefined,
        issue: undefined,
      };
      return;
    }
    if (this.active?.key === key) return;
    if (this.active !== undefined) await this.stopCapture();
    if (this.now().getTime() < this.retryAfter) return;
    this.startCapture(key, settings.camera.deviceId, signal);
  }

  private startCapture(
    key: string,
    deviceId: string,
    parentSignal: AbortSignal,
  ): void {
    const controller = new AbortController();
    const abort = () => controller.abort();
    parentSignal.addEventListener("abort", abort, { once: true });
    this.emptyFrames = 0;
    this.clearPreview();
    this.statusValue = {
      ...this.statusValue,
      state: "starting",
      deviceId,
      consensus: emptyShipmentTagConsensus(),
      latchedTagId: undefined,
      previewFrameAt: undefined,
      issue: undefined,
    };
    const promise = this.consumeFrames(deviceId, controller.signal)
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        this.clearPreview();
        this.retryAfter = this.now().getTime() + CAMERA_RETRY_MILLISECONDS;
        this.statusValue = {
          ...this.statusValue,
          state: "error",
          previewFrameAt: undefined,
          issue:
            "The selected camera could not keep running. Check the device and camera permission.",
        };
        this.logger.error("shipment-camera.capture-failed", {
          errorCode: safeErrorCode(error),
          device: safeIdentifier(deviceId === "" ? "default" : deviceId),
        });
      })
      .finally(() => {
        parentSignal.removeEventListener("abort", abort);
        if (this.active?.controller === controller) this.active = undefined;
      });
    this.active = { key, controller, promise };
  }

  private async consumeFrames(
    deviceId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const stop = new AbortController();
    const captureSignal = AbortSignal.any([signal, stop.signal]);
    let receivedFrame = false;
    let latest: DetectionFrame | undefined;
    let detecting: Promise<void> | undefined;
    let detectionFailure: unknown;

    // Only this loop calls the detector. While it is busy the camera keeps
    // draining, replacing the single pending frame instead of building a FIFO.
    const detectLatest = async (first: DetectionFrame) => {
      try {
        let next: DetectionFrame | undefined = first;
        while (next !== undefined && !captureSignal.aborted) {
          await this.processFrame(next, captureSignal, signal);
          next = latest;
          latest = undefined;
        }
      } catch (error) {
        detectionFailure = error;
        stop.abort();
      } finally {
        detecting = undefined;
      }
    };

    try {
      for await (const frame of this.camera.frames(
        { deviceId },
        captureSignal,
      )) {
        captureSignal.throwIfAborted();
        receivedFrame = true;
        const now = this.now();
        this.capturePreview(frame, now);
        const capturedAt = now.toISOString();
        this.statusValue = {
          ...this.statusValue,
          state: this.waitingForReview()
            ? "waiting-for-review"
            : this.scanInFlight === undefined
              ? "running"
              : "processing",
          lastFrameAt: capturedAt,
          previewFrameAt: this.previewSource?.capturedAt,
        };
        if (this.waitingForReview()) continue;
        const duringScan = this.scanInFlight !== undefined;
        if (detecting === undefined) {
          detecting = detectLatest({ frame, capturedAt, duringScan });
        } else {
          // The adapter may release or reuse its pixels after this iteration.
          latest = {
            frame: { ...frame, grayscale: Uint8Array.from(frame.grayscale) },
            capturedAt,
            duringScan,
          };
        }
      }
      if (!signal.aborted) {
        throw new Error(
          receivedFrame
            ? "The camera stream ended."
            : "The camera stream returned no frames.",
        );
      }
    } catch (error) {
      throw detectionFailure ?? error;
    } finally {
      stop.abort();
      latest = undefined;
      this.detector.close();
      await detecting;
      // A camera failure must not interrupt a shipment already submitted.
      await this.scanInFlight;
    }
  }

  private async processFrame(
    { frame, capturedAt, duringScan }: DetectionFrame,
    captureSignal: AbortSignal,
    shipmentSignal: AbortSignal,
  ): Promise<void> {
    if (this.waitingForReview()) return;
    const busy = duringScan || this.scanInFlight !== undefined;
    const detections = await this.detector.detect(frame);
    captureSignal.throwIfAborted();
    if (this.waitingForReview()) return;
    if (this.statusValue.issue !== undefined)
      this.statusValue = { ...this.statusValue, issue: undefined };
    if (detections.length === 0) {
      this.observeEmptyFrame();
      return;
    }
    this.emptyFrames = 0;
    if (detections.length > 1) {
      this.statusValue = {
        ...this.statusValue,
        consensus: emptyShipmentTagConsensus(),
        issue:
          "Multiple shipment tags are visible. Present one parcel at a time.",
      };
      return;
    }
    const detection = detections[0];
    if (detection === undefined) return;
    this.statusValue = {
      ...this.statusValue,
      lastDetectionAt: capturedAt,
    };
    // A second parcel must still be in view after the prior request settles.
    // Never enqueue a shipment based on an old view of the bench.
    if (busy) return;
    if (detection.tagId === this.statusValue.latchedTagId) {
      this.statusValue = {
        ...this.statusValue,
        consensus: emptyShipmentTagConsensus(),
      };
      return;
    }
    // Only error-corrected detections need the local assignment lookup.
    if (detection.hammingDistance !== 0) {
      await this.refreshKnownTags();
      captureSignal.throwIfAborted();
    }
    const observation = observeShipmentTagDetection(
      this.statusValue.consensus,
      detection,
      this.knownTagIds,
    );
    if (!observation.accepted) return;
    this.statusValue = {
      ...this.statusValue,
      consensus: observation.consensus,
    };
    if (observation.confirmedTagId === undefined) return;
    this.statusValue = {
      ...this.statusValue,
      state: "processing",
      consensus: emptyShipmentTagConsensus(),
      latchedTagId: observation.confirmedTagId,
    };
    const tagId = observation.confirmedTagId;
    this.scanInFlight = this.resolveTag(tagId, shipmentSignal).finally(() => {
      this.scanInFlight = undefined;
    });
  }

  private waitingForReview(): boolean {
    return this.statusValue.state === "waiting-for-review";
  }

  private async resolveTag(tagId: number, signal: AbortSignal): Promise<void> {
    try {
      const result = await this.scanner.scan(tagId, signal);
      if (signal.aborted) return;
      this.recordResult(result);
      if (this.soundEnabled) this.cue.play(result);
      this.knownTagIdsFetchedAt = 0;
    } catch (error) {
      if (signal.aborted) return;
      if (this.soundEnabled) this.cue.failure();
      this.statusValue = {
        ...this.statusValue,
        state: "running",
        issue:
          "The shipment tag could not be resolved. Review the parcel before retrying.",
      };
      this.logger.error("shipment-camera.scan-failed", {
        errorCode: safeErrorCode(error),
        tagId,
      });
    }
  }

  private recordResult(result: ShipmentScanResult): void {
    this.statusValue = {
      ...this.statusValue,
      state: result.state === "matched" ? "waiting-for-review" : "running",
      lastResult: result,
      lastResultAt: this.now().toISOString(),
      issue: undefined,
    };
  }

  private observeEmptyFrame(): void {
    this.emptyFrames += 1;
    if (this.emptyFrames < CAMERA_REARM_EMPTY_FRAMES) return;
    this.emptyFrames = 0;
    this.statusValue = {
      ...this.statusValue,
      consensus: emptyShipmentTagConsensus(),
      latchedTagId: undefined,
      issue: undefined,
    };
  }

  private async refreshKnownTags(): Promise<void> {
    const now = this.now().getTime();
    if (now - this.knownTagIdsFetchedAt < READY_TAG_REFRESH_MILLISECONDS) {
      return;
    }
    const status = await this.scanner.status();
    this.knownTagIds = new Set(status.readyTagIds);
    this.knownTagIdsFetchedAt = now;
  }

  private async stopCapture(): Promise<void> {
    const active = this.active;
    if (active === undefined) {
      this.clearPreview();
      return;
    }
    this.active = undefined;
    active.controller.abort();
    await active.promise;
    this.clearPreview();
  }

  private capturePreview(frame: CameraFrame, capturedAt: Date): void {
    const timestamp = capturedAt.getTime();
    if (
      this.previewSource !== undefined &&
      timestamp - this.previewSampledAt < CAMERA_PREVIEW_REFRESH_MILLISECONDS
    ) {
      return;
    }
    this.previewSampledAt = timestamp;
    this.previewSource = {
      capturedAt: capturedAt.toISOString(),
      frame: {
        width: frame.width,
        height: frame.height,
        grayscale: Uint8Array.from(frame.grayscale),
      },
    };
    this.previewEncoding = undefined;
  }

  private clearPreview(): void {
    this.previewSampledAt = 0;
    this.previewSource = undefined;
    this.previewEncoding = undefined;
  }
}

export function unavailableBackgroundCameraStatus(): BackgroundCameraStatus {
  return {
    state: "unavailable",
    deviceId: "",
    consensus: emptyShipmentTagConsensus(),
    issue: "Background capture is available while the service is running.",
  };
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const timer = setTimeout(done, milliseconds);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolvePromise();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function hostCue(success: boolean): void {
  if (process.platform !== "win32") {
    process.stdout.write("\u0007");
    return;
  }
  const sound = success ? "Asterisk" : "Hand";
  execFile(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `[System.Media.SystemSounds]::${sound}.Play()`,
    ],
    { timeout: 3_000, windowsHide: true },
    () => undefined,
  );
}
