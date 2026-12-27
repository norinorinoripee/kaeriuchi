import { describe, expect, it } from "vitest";
import { jpegSize } from "./jpeg-size";

const SOF = [0xff, 0xc0, 0, 11, 8, 0x2f, 0xd0, 0x3f, 0xc0, 1, 1, 0x11, 0];
const EXIF = [0xff, 0xe1, 0, 6, 1, 2, 3, 4];
const bytes = (...xs: number[][]) => new Uint8Array([0xff, 0xd8, ...xs.flat()]);

describe("jpegSize", () => {
  it("Exif の後ろにある縦横の画素の数を読む", () => {
    expect(jpegSize(bytes(EXIF, SOF))).toEqual({ width: 16320, height: 12240 });
  });
  it("JPEG でない・途中で切れている・大きさがないときは undefined", () => {
    for (const b of [
      new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      bytes(EXIF),
      bytes([0xff, 0xe1, 0, 0, 0, 0, 0, 0, 0]),
      bytes([0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0]),
    ])
      expect(jpegSize(b)).toBeUndefined();
  });
});
