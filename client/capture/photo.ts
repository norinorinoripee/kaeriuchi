import { fitWithin, type Size } from "@/domain/capture/geometry";
import { jpegSize } from "@/domain/capture/jpeg-size";

/**
 * 撮影の写真（U3）。画面を開いている間だけメモリに置く。IndexedDB・キャッシュ・ファイルには書かない（U3-PRIV-1）。
 * 読み込むときに向きを直し、長い辺を 2048px に縮める（U3-MEM-1）。元の大きさのデータはすぐに捨てる。
 */

export const PHOTO_MAX_SIDE = 2048;

/**
 * これより大きい写真（Android の2億画素など）は、img で読む。createImageBitmap は元の大きさのまま展開し、
 * 2億画素で約 1GB 使うが、img なら Chrome が縮めながら読む（約 100MB）。
 * これより小さい写真では、createImageBitmap のほうが少ない（2026-12-27 に測定）
 */
const HUGE_PIXELS = 100_000_000;
/** 大きさを読むのに見る、ファイルの先頭の長さ */
const HEAD_BYTES = 256 * 1024;

export interface Photo extends Size {
  canvas: HTMLCanvasElement;
}

export class PhotoError extends Error {
  constructor() {
    super("この しゃしんは よめなかったよ");
    this.name = "PhotoError";
  }
}

export async function loadPhoto(
  file: Blob,
  maxSide = PHOTO_MAX_SIDE,
): Promise<Photo> {
  const source = await decode(file);
  try {
    return draw(source.image, source, maxSide);
  } finally {
    source.close();
  }
}

/** 画面の中のカメラ（components/capture/camera-view.tsx）に、いま映っている1枚 */
export function photoFromVideo(
  video: HTMLVideoElement,
  maxSide = PHOTO_MAX_SIDE,
): Photo {
  const size = { width: video.videoWidth, height: video.videoHeight };
  if (!size.width || !size.height) throw new PhotoError();
  return draw(video, size, maxSide);
}

function draw(image: CanvasImageSource, from: Size, maxSide: number): Photo {
  const size = fitWithin(from, maxSide);
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new PhotoError();
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, size.width, size.height);
  return { canvas, ...size };
}

interface Source extends Size {
  image: CanvasImageSource;
  close: () => void;
}

async function decode(file: Blob): Promise<Source> {
  const head = await file.slice(0, HEAD_BYTES).arrayBuffer();
  const size = jpegSize(new Uint8Array(head));
  if (size && size.width * size.height > HUGE_PIXELS) return decodeImg(file);
  try {
    const b = await createImageBitmap(file, { imageOrientation: "from-image" });
    return {
      image: b,
      width: b.width,
      height: b.height,
      close: () => b.close(),
    };
  } catch {
    // メモリが足りずに展開できなかったときも、縮めながら読めることがある
    return decodeImg(file);
  }
}

/** 向きは、img が写真の情報どおりに直す */
function decodeImg(file: Blob): Promise<Source> {
  const url = URL.createObjectURL(file);
  const img = new Image();
  const close = () => {
    img.src = "";
    URL.revokeObjectURL(url);
  };
  return new Promise((resolve, reject) => {
    img.onload = () =>
      resolve({
        image: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
        close,
      });
    img.onerror = () => {
      img.onload = img.onerror = null;
      close();
      reject(new PhotoError());
    };
    img.src = url;
  });
}

/** 写真を捨てる（キャンバスの中身を消して、大きさを 0 にする） */
export function discardPhoto(photo: Photo | null | undefined) {
  if (!photo) return;
  photo.canvas.getContext("2d")?.clearRect(0, 0, photo.width, photo.height);
  photo.canvas.width = 0;
  photo.canvas.height = 0;
}
