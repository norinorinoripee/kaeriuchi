import type { LoggingConfig } from "@aws-sdk/client-bedrock";
import { describe, expect, it, vi } from "vitest";
import { type LoggingApi, setLogging, textOnly } from "./invocation-logging";

const wanted = { logGroupName: "mine", roleArn: "role" };
const mine = textOnly("mine", "role");

function api(start?: LoggingConfig) {
  let config = start;
  return {
    current: vi.fn(async () => config),
    put: vi.fn<LoggingApi["put"]>(async (next) => {
      config = next;
    }),
    remove: vi.fn(async () => {
      config = undefined;
    }),
  };
}

describe("AI の呼び出しの記録", () => {
  it("文章だけを残す。写真・音声・動画は、残さないとはっきり書く", async () => {
    const a = api();
    await setLogging("Create", wanted, a);
    expect(a.put).toHaveBeenCalledWith({
      cloudWatchConfig: { logGroupName: "mine", roleArn: "role" },
      textDataDeliveryEnabled: true,
      imageDataDeliveryEnabled: false,
      embeddingDataDeliveryEnabled: false,
      videoDataDeliveryEnabled: false,
      audioDataDeliveryEnabled: false,
    });
  });

  it("自分の設定なら、画像を残すように変えられていても直す", async () => {
    const a = api({ ...mine, imageDataDeliveryEnabled: true });
    await setLogging("Update", wanted, a);
    expect((await a.current())?.imageDataDeliveryEnabled).toBe(false);
  });

  it("ほかの用途の記録があれば、替えない・消さない", async () => {
    for (const other of [
      textOnly("other", "role"),
      { s3Config: { bucketName: "other" } },
      { ...mine, s3Config: { bucketName: "other" } },
    ]) {
      const a = api(other);
      await expect(setLogging("Create", wanted, a)).rejects.toThrow(/別の場所/);
      await setLogging("Delete", wanted, a);
      expect(a.put).not.toHaveBeenCalled();
      expect(a.remove).not.toHaveBeenCalled();
    }
  });

  it("消すときは、自分の設定だけを消す", async () => {
    const a = api(mine);
    await setLogging("Delete", wanted, a);
    expect(a.remove).toHaveBeenCalledOnce();
  });

  it("写真を残さない設定にならなければ、記録を止めて失敗にする", async () => {
    const a = api();
    a.current.mockResolvedValueOnce(undefined);
    a.current.mockResolvedValueOnce({
      ...mine,
      imageDataDeliveryEnabled: undefined,
    });
    await expect(setLogging("Create", wanted, a)).rejects.toThrow(/写真/);
    expect(a.remove).toHaveBeenCalledOnce();
  });

  it("権限が行きわたるまで待ってやり直す。ほかの失敗と、直らないものは失敗にする", async () => {
    const invalid = Object.assign(new Error("role"), {
      name: "ValidationException",
    });
    const sleep = vi.fn(async () => {});
    const later = api();
    later.put.mockRejectedValueOnce(invalid);
    await setLogging("Create", wanted, later, sleep);
    expect(sleep).toHaveBeenCalledOnce();

    const never = api();
    never.put.mockRejectedValue(invalid);
    await expect(setLogging("Create", wanted, never, sleep)).rejects.toThrow();
    expect(never.put).toHaveBeenCalledTimes(6);

    const denied = api();
    denied.put.mockRejectedValue(new Error("denied"));
    await expect(setLogging("Create", wanted, denied)).rejects.toThrow(
      "denied",
    );
    expect(denied.put).toHaveBeenCalledOnce();
  });

  it("待つ時間を渡さなければ、10秒ずつ待つ", async () => {
    vi.useFakeTimers();
    const a = api();
    a.put.mockRejectedValueOnce(
      Object.assign(new Error("role"), { name: "ValidationException" }),
    );
    const done = setLogging("Create", wanted, a);
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    vi.useRealTimers();
    expect(a.put).toHaveBeenCalledTimes(2);
  });
});
