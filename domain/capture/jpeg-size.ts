import type { Size } from "./geometry";

/** JPEG の先頭の部分から、縦横の画素の数を読む（画像を展開しない）。読めなければ undefined */
export function jpegSize(b: Uint8Array): Size | undefined {
  if (b[0] !== 0xff || b[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 9 <= b.length && b[i] === 0xff) {
    const marker = b[i + 1];
    if (marker === 0xda) return undefined;
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isSof)
      return {
        height: (b[i + 5] << 8) | b[i + 6],
        width: (b[i + 7] << 8) | b[i + 8],
      };
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2) return undefined;
    i += 2 + len;
  }
  return undefined;
}
