import { describe, expect, it } from "vitest";
import { usesInAppCamera } from "./camera";

const android =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36";
const iphone =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";

describe("usesInAppCamera", () => {
  it("Android では、画面の中のカメラを使う", () => {
    expect(usesInAppCamera({ userAgent: android, mediaDevices: {} })).toBe(
      true,
    );
  });
  it("カメラの機能がないブラウザーと、iPhone では使わない", () => {
    expect(usesInAppCamera({ userAgent: android })).toBe(false);
    expect(usesInAppCamera({ userAgent: iphone, mediaDevices: {} })).toBe(
      false,
    );
  });
});
