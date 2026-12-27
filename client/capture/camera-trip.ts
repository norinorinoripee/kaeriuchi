import { SUBJECT_LABELS, type Subject } from "@/shared/problem";

/**
 * カメラを開いている間に、ブラウザーがページを止めたことに気づくための印。
 * メモリの少ない Android では、カメラから戻るとページが最初から読み直され、撮った写真は届かない。
 * 残すのは時刻と選んだ教科だけ（写真は残さない・U3-PRIV-1）。
 */
const KEY = "kaeriuchi:camera-trip";
const LIMIT_MS = 10 * 60 * 1000;

export function leaveForCamera(subject: Subject | undefined): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ at: Date.now(), subject }));
  } catch {}
}

/** 無事に戻った・画面を離れた */
export function backFromCamera(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {}
}

/** カメラに行ったまま読み直されていれば、選んでいた教科を返す。印は消す */
export function lostCameraTrip(): { subject?: Subject } | undefined {
  try {
    const raw = sessionStorage.getItem(KEY);
    backFromCamera();
    if (!raw) return undefined;
    const { at, subject } = JSON.parse(raw);
    if (!(Date.now() - at < LIMIT_MS)) return undefined;
    return { subject: subject in SUBJECT_LABELS ? subject : undefined };
  } catch {
    return undefined;
  }
}
