import { describe, expect, it } from "vitest";
import { checkImage } from "@/server/ai/image";
import { stripJpegMetadata } from "./strip-metadata";

const seg = (marker: number, payload: number[]) => {
  const n = payload.length + 2;
  return [0xff, marker, n >> 8, n & 0xff, ...payload];
};
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const JFIF = seg(0xe0, [...ascii("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
const ICC = seg(0xe2, ascii("ICC_PROFILE\0"));
const SOF = seg(0xc0, [8, 0, 50, 0, 100, 1, 1, 0x11, 0]);
// 画像のデータの中に、区切りに見えるバイト（ff e1）があっても触らない
const DATA = [
  ...seg(0xda, [1, 1, 0, 0, 0x3f, 0]),
  1,
  0xff,
  0xe1,
  0,
  4,
  0xff,
  0xd9,
];
const jpeg = (...extra: number[][]) =>
  new Uint8Array([0xff, 0xd8, ...JFIF, ...extra.flat(), ...SOF, ...DATA]);

describe("stripJpegMetadata", () => {
  it("iPhone の Safari が付ける Exif と IPTC を外すと、サーバーが受け付ける", () => {
    const iphone = jpeg(
      seg(0xe1, ascii("Exif\0\0MM")),
      seg(0xed, ascii("Photoshop 3.0\0")),
      seg(0xfe, ascii("comment")),
      ICC,
    );
    expect(checkImage(iphone)).toMatchObject({ ok: false, error: "metadata" });
    const out = stripJpegMetadata(iphone);
    expect(out).toEqual(jpeg(ICC));
    expect(checkImage(out)).toMatchObject({ ok: true, width: 100, height: 50 });
  });

  it("付いていなければ、中身は変わらない", () => {
    expect(stripJpegMetadata(jpeg())).toEqual(jpeg());
  });

  it("JPEG でない・壊れているものは、そのまま返す", () => {
    for (const b of [
      new Uint8Array([1, 2, 3, 4, 5]),
      new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0]),
      new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 0, 0]),
      new Uint8Array([0xff, 0xd8, ...JFIF]),
    ])
      expect(stripJpegMetadata(b)).toBe(b);
  });
});
