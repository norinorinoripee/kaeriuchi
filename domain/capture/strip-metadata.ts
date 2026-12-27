/**
 * JPEG から、撮影の情報などの区切り（Exif・XMP の APP1、IPTC の APP13、コメント）を取り除く。画質は変わらない。
 * iPhone の Safari は、キャンバスから作った JPEG にも Exif と IPTC の区切りを付ける（中身は向きと大きさだけ）。
 * サーバーはこれらが残った画像を受け付けないため（U2-PRIV-1）、送る前に端末で必ず外す。
 * 形がおかしければ、そのまま返す（サーバーの検証で止まる）。
 */
const DROP = new Set([0xe1, 0xed, 0xfe]);

export function stripJpegMetadata(
  b: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  if (b[0] !== 0xff || b[1] !== 0xd8) return b;
  const keep: Uint8Array[] = [b.subarray(0, 2)];
  let i = 2;
  while (i + 4 <= b.length && b[i] === 0xff) {
    const marker = b[i + 1];
    if (marker === 0xda) {
      // ここから先は画像のデータ
      keep.push(b.subarray(i));
      const out = new Uint8Array(keep.reduce((n, k) => n + k.length, 0));
      let at = 0;
      for (const k of keep) {
        out.set(k, at);
        at += k.length;
      }
      return out;
    }
    const end = i + 2 + ((b[i + 2] << 8) | b[i + 3]);
    if (end < i + 4 || end > b.length) return b;
    if (!DROP.has(marker)) keep.push(b.subarray(i, end));
    i = end;
  }
  return b;
}
