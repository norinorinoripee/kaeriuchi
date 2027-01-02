/**
 * アプリの画面の中のカメラ（Android だけ）。
 * スマホのカメラアプリを呼ぶと、メモリの少ない Android では、裏に回ったブラウザーが止められて写真が届かないことがある。
 * 画面の中で撮れば、ブラウザーが裏に回らない。iPhone・iPad は、カメラアプリを呼ぶ方法で撮れているので変えない。
 */
export function usesInAppCamera(
  nav: Pick<Navigator, "userAgent"> & { mediaDevices?: unknown } = navigator,
): boolean {
  return /Android/.test(nav.userAgent) && !!nav.mediaDevices;
}

/** これより粗い映像（長い辺）なら、近づいて撮るように案内する */
export const COARSE_SIDE = 1600;

/** 背面のカメラを開く。写真は長い辺 2048px に縮めて使うので、それより少し大きい映像を頼む */
export function openCamera(): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      facingMode: { ideal: "environment" },
      width: { ideal: 2560 },
      height: { ideal: 1920 },
    },
  });
}

export function closeCamera(stream: MediaStream | null | undefined): void {
  for (const t of stream?.getTracks() ?? []) t.stop();
}
