import { expect, type Page, test } from "@playwright/test";
import { expectNoA11yViolations, failOnCspViolations, toHome } from "./helpers";

/**
 * 画面の中のカメラ（Android）。Chromium の偽のカメラの映像で、撮る → 囲む → 登録まで動かす。
 * iPhone（WebKit）では、これまでどおりスマホのカメラアプリを呼ぶ。
 */
test.use({
  launchOptions: async ({ browserName, launchOptions }, use) =>
    use(
      browserName === "chromium"
        ? {
            ...launchOptions,
            args: [
              "--use-fake-device-for-media-stream",
              "--use-fake-ui-for-media-stream",
            ],
          }
        : launchOptions,
    ),
});

failOnCspViolations();

/** 開いたカメラの映像を覚えておく（止まったかを確かめるため） */
async function watchCamera(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __tracks: MediaStreamTrack[] };
    w.__tracks = [];
    const md = navigator.mediaDevices;
    if (!md) return;
    const orig = md.getUserMedia.bind(md);
    md.getUserMedia = async (c) => {
      const s = await orig(c);
      w.__tracks.push(...s.getTracks());
      return s;
    };
  });
}

const trackStates = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __tracks: MediaStreamTrack[] }).__tracks.map(
      (t) => t.readyState,
    ),
  );

async function toPick(page: Page) {
  await watchCamera(page);
  await toHome(page);
  await page.goto("/capture");
  await page.getByRole("button", { name: "さんすう・すうがく" }).click();
}

test("画面の中のカメラで撮って、ミスモンの登録まで進める。撮ったらカメラは止まる", async ({
  page,
  browserName,
}) => {
  await toPick(page);
  if (browserName !== "chromium") {
    // iPhone：スマホのカメラアプリを呼ぶ
    const chooser = page.waitForEvent("filechooser");
    await page.getByText("📷 しゃしんを とる").click();
    await chooser;
    return;
  }
  await page.getByRole("button", { name: "📷 しゃしんを とる" }).click();
  const shoot = page.getByRole("button", { name: "📷 とる", exact: true });
  await expect(shoot).toBeEnabled();
  await expectNoA11yViolations(page);
  // 縦に長い映像（本物のスマホを縦に持ったとき）でも、ボタンが画面の中にある
  await page
    .locator("video")
    .evaluate((v) => v.setAttribute("style", "aspect-ratio: 3 / 4"));
  await expect(shoot).toBeInViewport({ ratio: 1 });
  await shoot.click();

  await expect(
    page.getByRole("heading", { name: "まちがえた もんだいを かこもう" }),
  ).toBeVisible();
  expect(await trackStates(page)).toEqual(["ended"]);

  // 撮った写真に、映像が写っている（偽の映像は2色。写っていなければ1色になる）
  const editor = page.getByTestId("frame-editor");
  const colors = await editor.locator("canvas").evaluate((c) => {
    const canvas = c as HTMLCanvasElement;
    const d = canvas
      .getContext("2d")
      ?.getImageData(0, 0, canvas.width, canvas.height).data;
    const seen = new Set<number>();
    for (let i = 0; d && i < d.length; i += 4 * 997)
      seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
    return seen.size;
  });
  expect(colors).toBeGreaterThan(1);

  await editor.evaluate((el) => el.scrollIntoView({ block: "start" }));
  const box = await editor.boundingBox();
  if (!box) throw new Error("no editor");
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.6, {
    steps: 8,
  });
  await page.mouse.up();
  await page.getByRole("button", { name: "つぎへ（1もん）" }).click();
  await page.getByRole("button", { name: "おくる（1もん）" }).click();
  await expect(page.getByLabel("もんだい")).toHaveValue("1/2 + 1/3 = ?");
  await page.getByRole("button", { name: "これで とうろく する" }).click();
  await expect(
    page.getByRole("heading", { name: /あらわれた！/ }),
  ).toBeVisible();
});

test("カメラの途中でもどると、カメラが止まる。スマホのカメラにも切り替えられる", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "画面の中のカメラは Android だけ");
  await toPick(page);
  const open = page.getByRole("button", { name: "📷 しゃしんを とる" });
  const shoot = page.getByRole("button", { name: "📷 とる", exact: true });
  await open.click();
  await expect(shoot).toBeEnabled();
  await page.getByRole("button", { name: "もどる" }).click();
  await expect(open).toBeVisible();
  expect(await trackStates(page)).toEqual(["ended"]);

  await open.click();
  await expect(shoot).toBeEnabled();
  await page.getByRole("button", { name: "スマホの カメラで とる" }).click();
  expect(await trackStates(page)).toEqual(["ended", "ended"]);
  const chooser = page.waitForEvent("filechooser");
  await page.getByText("📷 スマホの カメラで とる").click();
  await chooser;
});

test("カメラの途中で裏に回ると止まり、戻ると また映る", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "画面の中のカメラは Android だけ");
  await toPick(page);
  await page.getByRole("button", { name: "📷 しゃしんを とる" }).click();
  const shoot = page.getByRole("button", { name: "📷 とる", exact: true });
  await expect(shoot).toBeEnabled();
  const visibility = (v: string) =>
    page.evaluate((state) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, v);
  await visibility("hidden");
  await expect(shoot).toBeDisabled();
  expect(await trackStates(page)).toEqual(["ended"]);
  await visibility("visible");
  await expect(shoot).toBeEnabled();
  expect(await trackStates(page)).toEqual(["ended", "live"]);
});
