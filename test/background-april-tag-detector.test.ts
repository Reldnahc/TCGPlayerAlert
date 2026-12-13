import { createCanvas } from "@napi-rs/canvas";
import { describe, expect, it } from "vitest";
import { createShipmentAprilTag } from "../src/april-tag.js";
import { WasmShipmentTagDetector } from "../src/background-april-tag-detector.js";

describe("background AprilTag detector", () => {
  it("detects the same generated shipment tag without a browser", async () => {
    const frame = renderMarker(42);
    const detector = new WasmShipmentTagDetector();

    try {
      expect(await detector.detect(frame)).toEqual([
        expect.objectContaining({ tagId: 42, hammingDistance: 0 }),
      ]);
    } finally {
      detector.close();
    }
  });

  it("decodes a small marker in a noisy 720p frame and rejects the empty background", async () => {
    const width = 1280;
    const height = 720;
    const grayscale = new Uint8Array(width * height);
    let seed = 43;
    for (let i = 0; i < grayscale.length; i++) {
      seed = (1664525 * seed + 1013904223) >>> 0;
      grayscale[i] = 182 + Math.floor((seed / 4294967296) * 36);
    }
    const frame = { width, height, grayscale };
    const detector = new WasmShipmentTagDetector();
    try {
      expect(await detector.detect(frame)).toEqual([]);
      const marker = renderMarker(42, 8);
      for (let y = 0; y < marker.height; y++) {
        grayscale.set(
          marker.grayscale.subarray(y * marker.width, (y + 1) * marker.width),
          (y + 250) * width + 550,
        );
      }
      expect(await detector.detect(frame)).toEqual([
        expect.objectContaining({ tagId: 42, hammingDistance: 0 }),
      ]);
    } finally {
      detector.close();
    }
  });
});

function renderMarker(tagId: number, modulePixels = 48) {
  const marker = createShipmentAprilTag(tagId);
  const modules = marker.rows.length + marker.quietZoneModules * 2;
  const width = modules * modulePixels;
  const height = width;
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = "white";
  context.fillRect(0, 0, width, height);
  context.fillStyle = "black";
  for (const [row, values] of marker.rows.entries()) {
    for (let column = 0; column < values.length; column += 1) {
      const value = values[column];
      if (value !== "1") continue;
      context.fillRect(
        (column + marker.quietZoneModules) * modulePixels,
        (row + marker.quietZoneModules) * modulePixels,
        modulePixels,
        modulePixels,
      );
    }
  }
  const rgba = context.getImageData(0, 0, width, height).data;
  const grayscale = new Uint8Array(width * height);
  for (let pixel = 0; pixel < grayscale.length; pixel += 1) {
    const offset = pixel * 4;
    grayscale[pixel] = Math.round(
      Number(rgba[offset]) * 0.2126 +
        Number(rgba[offset + 1]) * 0.7152 +
        Number(rgba[offset + 2]) * 0.0722,
    );
  }
  return { width, height, grayscale };
}
