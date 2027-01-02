"use client";

import { useEffect, useRef, useState } from "react";
import { COARSE_SIDE, closeCamera, openCamera } from "@/client/capture/camera";
import { type Photo, photoFromVideo } from "@/client/capture/photo";
import { Button, Page } from "@/components/ui";

/**
 * アプリの画面の中のカメラ（Android）。映像は保存も送信もせず、撮った1枚だけをメモリに置く（U3-PRIV-1）。
 * 画面を離れたとき・裏に回ったときは、カメラを止める。
 */
export default function CameraView({
  onPhoto,
  onFail,
  onPhone,
  onBack,
}: {
  onPhoto: (photo: Photo) => void;
  /** カメラを開けなかった（許可されなかった・カメラがない・ほかのアプリが使っている） */
  onFail: () => void;
  /** スマホのカメラアプリで撮る方法に切り替える */
  onPhone: () => void;
  onBack: () => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [side, setSide] = useState(0);
  const fail = useRef(onFail);
  fail.current = onFail;

  useEffect(() => {
    let stream: MediaStream | null = null;
    // 開いている途中で止めたものを、あとから使わないための番号
    let turn = 0;
    const stop = () => {
      turn++;
      closeCamera(stream);
      stream = null;
      setSide(0);
    };
    const start = async () => {
      const mine = ++turn;
      try {
        const opened = await openCamera();
        if (mine !== turn || !video.current) return closeCamera(opened);
        stream = opened;
        // 使っている途中で、カメラが取り上げられた
        opened.getVideoTracks()[0]?.addEventListener("ended", () => {
          if (mine === turn) fail.current();
        });
        video.current.srcObject = opened;
        await video.current.play();
      } catch {
        if (mine === turn) fail.current();
      }
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") stop();
      else if (!stream) start();
    };
    start();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      stop();
    };
  }, []);

  const measure = () => {
    const v = video.current;
    if (v) setSide(Math.max(v.videoWidth, v.videoHeight));
  };

  const shoot = () => {
    if (!video.current) return;
    try {
      onPhoto(photoFromVideo(video.current));
    } catch {
      onFail();
    }
  };

  return (
    <Page
      title="テストを うつそう"
      footer={
        <>
          <Button variant="secondary" onClick={onPhone}>
            スマホの カメラで とる
          </Button>
          <Button variant="secondary" onClick={onBack}>
            もどる
          </Button>
        </>
      }
    >
      <output className="text-sm">
        {!side
          ? "カメラを じゅんびちゅう…「きょか」を きかれたら、おうちの ひとと おしてね"
          : side < COARSE_SIDE
            ? "まちがえた もんだいに ちかづいて、じが はっきり みえたら とってね"
            : "じが はっきり みえたら とってね"}
      </output>
      <video
        ref={video}
        muted
        playsInline
        aria-label="カメラに うつっている ところ"
        onLoadedData={measure}
        onResize={measure}
        className="max-h-[50dvh] min-h-60 w-full rounded-[var(--radius)] bg-black object-contain"
      />
      {/* 縦に長い映像でも、画面の外に出ないように、映像のすぐ下に置く */}
      <Button onClick={shoot} disabled={!side} className="py-4 text-xl">
        📷 とる
      </Button>
    </Page>
  );
}
