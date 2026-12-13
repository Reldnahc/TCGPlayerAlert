import { parentPort } from "node:worker_threads";
import { WasmShipmentTagDetector } from "./background-april-tag-detector.js";
import type { CameraFrame } from "./camera-capture.js";

const port = parentPort;
if (port === null) throw new Error("A detector worker port is required.");

const detector = new WasmShipmentTagDetector();
port.on("message", (frame: CameraFrame) => {
  void detector.detect(frame).then(
    (detections) => port.postMessage(detections),
    () => port.postMessage(null),
  );
});
