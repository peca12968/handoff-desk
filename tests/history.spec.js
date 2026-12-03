import { expect, test } from "@playwright/test";
import texts from "../examples/revision-history.json" with { type: "json" };
import quoteCase from "../examples/quote-location.json" with { type: "json" };

const editor = page => page.getByRole("textbox", { name: "交班內容" });
const button = (page, name) => page.getByRole("button", { name, exact: true });
const historyPanel = page => page.getByRole("region", { name: "版本歷史" });

async function create(page, text) {
  await page.goto("/");
  await editor(page).fill(text);
  await button(page, "建立紀錄").click();
  await expect(page.getByRole("status")).toHaveText("已儲存第 1 版");
  return "/api/notes/" + new URL(page.url()).searchParams.get("note");
}

async function write(request, endpoint, text) {
  const head = await request.get(endpoint);
  const saved = await request.put(endpoint, { headers: {
    "Content-Type": "text/plain; charset=utf-8", "If-Match": head.headers().etag
  }, data: text });
  expect(saved.status()).toBe(204);
}

test("history stages a reversible draft and keeps the ETag through a concurrent edit", async ({ page, request }) => {
  const endpoint = await create(page, texts.original);
  await write(request, endpoint, texts.initial_head);
  await page.reload();
  await expect(editor(page)).toHaveValue(texts.initial_head);
  await button(page, "查看版本歷史").click();
  const history = historyPanel(page);
  const stage = history.getByRole("button", { name: "載入舊版至草稿" });
  await expect(history.locator("#history-selected-text")).toHaveValue(texts.original);
  await expect(history.locator("#history-head-text")).toHaveText(texts.initial_head);
  await editor(page).fill("尚未儲存的交班修改");
  await expect(stage).toBeDisabled();
  await expect(history.locator("#history-selected-text")).toHaveValue(texts.original);
  await editor(page).fill(texts.initial_head);
  await expect(stage).toBeEnabled();

  await write(request, endpoint, texts.concurrent);
  await stage.click();
  await expect(editor(page)).toHaveValue(texts.original);
  await expect(editor(page)).toBeFocused();
  const still = await request.get(endpoint);
  expect(still.headers()["handoff-revision"]).toBe("3");
  expect(await still.text()).toBe(texts.concurrent);
  const attempted = page.waitForResponse(response => response.request().method() === "PUT" && response.url().endsWith(endpoint));
  await button(page, "儲存修改").click();
  expect((await attempted).status()).toBe(412);
  await expect(page.locator("#latest-text")).toHaveText(texts.concurrent);
  await expect(editor(page)).toHaveValue(texts.original);
  await editor(page).fill(texts.merged);
  await button(page, "儲存合併結果").click();
  await expect(page.getByRole("status")).toHaveText("已儲存第 4 版");
  for (const [index, value] of [texts.original, texts.initial_head, texts.concurrent, texts.merged].entries()) {
    const revision = await request.get(`${endpoint}/revisions/${index + 1}`);
    expect(revision.status()).toBe(200);
    expect(await revision.text()).toBe(value);
  }
});

test("paginates immutable revisions and ignores late previews on a phone", async ({ page, request }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const endpoint = await create(page, "內容 1");
  for (let rev = 2; rev <= 23; rev++) await write(request, endpoint, `內容 ${rev}`);
  let unblock, observed;
  const gate = new Promise(resolve => { unblock = resolve; });
  const started = new Promise(resolve => { observed = resolve; });
  await page.route("**/revisions/22", async route => {
    const response = await route.fetch();
    observed();
    await gate;
    await route.fulfill({ response }).catch(() => {});
  });
  await page.reload();
  await expect(editor(page)).toHaveValue("內容 23");
  const history = historyPanel(page);
  const select = history.getByLabel("查看版本");
  const preview = history.locator("#history-selected-text");
  try {
    await button(page, "查看版本歷史").click();
    await started;
    await expect(select.getByRole("option")).toHaveCount(20);
    await select.selectOption("21");
    await expect(preview).toHaveValue("內容 21");
  } finally { unblock(); }
  await expect(preview).toHaveValue("內容 21");
  await button(history, "固定選取版為對照").click();
  await history.getByRole("button", { name: "較舊版本" }).click();
  await expect(select.getByRole("option")).toHaveCount(3);
  await select.selectOption("1");
  await expect(preview).toHaveValue("內容 1");
  await expect(history.locator("#history-head-text")).toHaveText("內容 21");
  await button(history, "改用列表最新版").click();
  await expect(history.getByRole("button", { name: "較舊版本" })).toBeDisabled();
  await write(request, endpoint, "內容 24");
  await expect(history.locator("#history-head-text")).toHaveText("內容 23");
  await history.getByRole("button", { name: "更新版本列表" }).click();
  await expect(history.locator("#history-head-text")).toHaveText("內容 24");
  await expect(editor(page)).toHaveValue("內容 23");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("locates a quote after a paragraph moves and revisits it after reloading", async ({ page, request, context }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  const endpoint = await create(page, quoteCase.source);
  const [moved, ambiguous, missing] = quoteCase.states;
  await write(request, endpoint, moved.text);
  await page.reload();
  await expect(editor(page)).toHaveValue(moved.text);
  await button(page, "查看版本歷史").click();
  const history = historyPanel(page);
  const selection = history.locator("#history-selected-text");
  const locate = button(history, "在對照版定位選取文字");
  const clear = button(history, "清除定位");
  const result = history.locator("#history-quote-status");
  const highlight = history.locator("#history-head-text mark");
  await expect(selection).toHaveValue(quoteCase.source);
  await locate.click();
  await expect(result).toHaveText("請先在選取版本中圈選完整文字。");
  await selection.focus();
  await selection.evaluate((control, { start, end }) => control.setSelectionRange(start, end), quoteCase.selection);
  await page.keyboard.press("Tab");
  await expect(locate).toBeFocused();
  await page.keyboard.press("Enter");

  const [candidate] = moved.candidates;
  await expect(result).toHaveText(`第 1 版選取的文字在第 2 版找到 ${moved.occurrences} 處相同引文，已標示最符合的位置。`);
  await expect(highlight).toHaveText(quoteCase.source.slice(quoteCase.selection.start, quoteCase.selection.end));
  expect(await highlight.evaluate(mark => [mark.previousSibling.textContent.length,
    mark.previousSibling.textContent.length + mark.textContent.length])).toEqual([candidate.start, candidate.end]);
  await expect(locate).toBeFocused();

  await write(request, endpoint, ambiguous.text);
  await button(history, "更新版本列表").click();
  await expect(result).toHaveText(`第 1 版選取的文字在第 3 版有 ${ambiguous.candidates.length} 處並列，請比對前後文。`);
  await expect(highlight).toHaveCount(0);
  await expect(editor(page)).toHaveValue(moved.text);

  await write(request, endpoint, missing.text);
  await page.reload();
  await expect(editor(page)).toHaveValue(missing.text);
  await button(page, "查看版本歷史").click();
  await expect(result).toHaveText("第 1 版選取的文字在第 4 版找不到相同引文。");
  await expect(highlight).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  const anotherTab = await context.newPage();
  await anotherTab.goto(page.url());
  await button(anotherTab, "查看版本歷史").click();
  await expect(anotherTab.locator("#history-head-text")).toHaveText(missing.text);
  await expect(anotherTab.locator("#history-quote-status")).toBeEmpty();
  await anotherTab.close();

  await clear.click();
  await expect(selection).toBeFocused();
  await page.reload();
  await button(page, "查看版本歷史").click();
  await expect(history.locator("#history-head-text")).toHaveText(missing.text);
  await expect(result).toBeEmpty();
  const current = await request.get(endpoint);
  expect(current.headers()["handoff-revision"]).toBe("4");
  expect(await current.text()).toBe(missing.text);
});


test("pins two historical versions, shows line differences and preserves the pair on refresh", async ({ page, request }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const original = "送貨：下午\n驗收：北門\n備品：一樓";
  const pinned = "送貨：三點\n驗收：北門\n補記：核對箱數\n備品：一樓";
  const changed = pinned.replace("一樓", "二樓");
  const endpoint = await create(page, original);
  await write(request, endpoint, pinned);
  await write(request, endpoint, changed);
  await page.reload();
  await expect(editor(page)).toHaveValue(changed);
  await button(page, "查看版本歷史").click();
  const panel = historyPanel(page);
  const selected = panel.getByLabel("查看版本");
  await expect(selected).toHaveValue("2");
  await button(panel, "固定選取版為對照").click();
  await expect(panel.locator("#history-reference")).toHaveText("已固定第 2 版作為對照。");
  await selected.selectOption("1");
  await expect(panel.locator("#history-selected-text")).toHaveValue(original);
  await expect(panel.locator("#history-head-text")).toHaveText(pinned);
  await panel.getByText("查看這兩版的逐行差異", { exact: true }).click();
  const diff = panel.locator("#history-diff-blocks > li");
  await expect(diff).toHaveCount(2);
  await expect(diff.first()).toContainText("送貨：下午");
  await expect(diff.first()).toContainText("送貨：三點");
  await expect(diff.last()).toContainText("對照版 · 第 2 版");
  await expect(diff.last()).toContainText("第 3 行起 · 1 行");
  await expect(diff.last()).toContainText("補記：核對箱數");

  await write(request, endpoint, changed.replace("北門", "南門"));
  await button(panel, "更新版本列表").click();
  await expect(selected).toHaveValue("1");
  await expect(panel.locator("#history-head-title")).toHaveText("對照第 2 版");
  await expect(diff).toHaveCount(2);
  await button(panel, "改用列表最新版").click();
  await expect(panel.locator("#history-head-title")).toHaveText("對照第 4 版");
  await expect(diff.first()).toContainText("南門");
  await expect(editor(page)).toHaveValue(changed);
  expect((await request.get(endpoint)).headers()["handoff-revision"]).toBe("4");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("shares the displayed historical pair as a read-only link across devices", async ({page, request, browser}) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {value:undefined}));
  const endpoint = await create(page, "第一班：門口待清點\n備品：一樓");
  await write(request, endpoint, "第二班：門口已清點\n備品：一樓");
  await write(request, endpoint, "第三班：門口已清點\n備品：二樓");
  const note = new URL(page.url()).searchParams.get("note");
  await page.reload();
  await expect(editor(page)).toHaveValue("第三班：門口已清點\n備品：二樓");
  await button(page, "查看版本歷史").click();
  const panel = historyPanel(page);
  await expect(panel.getByLabel("查看版本")).toHaveValue("2");
  await button(panel, "固定選取版為對照").click();
  await panel.getByLabel("查看版本").selectOption("1");
  const link = panel.getByRole("link", {name:"開啟唯讀對照"});
  await expect(link).toBeVisible();
  const href = await link.getAttribute("href");
  expect([...new URL(href).searchParams]).toEqual([["note",note],["compare","1,2"]]);
  await button(panel, "複製對照連結").click();
  const copy = panel.getByLabel("唯讀對照連結");
  await expect(copy).toHaveValue(href);
  await expect(copy).toBeFocused();

  await write(request, endpoint, "第四班：新增的更新");
  const other = await browser.newContext({viewport:{width:360,height:820}});
  try {
    const view = await other.newPage();
    const requests = [];
    const storageKey = "handoff-desk:draft:v1:" + note;
    await view.addInitScript(key => sessionStorage.setItem(key, "另一個裝置的草稿"), storageKey);
    view.on("request", req => {
      const path = new URL(req.url()).pathname;
      if (path.startsWith(endpoint)) requests.push(req.method() + " " + path);
    });
    await view.goto(href);
    await expect(view.getByRole("heading",{name:"唯讀版本對照"})).toBeVisible();
    await expect(view.locator("#history-selected-text")).toHaveValue("第一班：門口待清點\n備品：一樓");
    await expect(view.locator("#history-head-text")).toHaveText("第二班：門口已清點\n備品：一樓");
    await expect(view.locator("#history-diff-blocks > li").first()).toContainText("第二班：門口已清點");
    await expect(editor(view)).toBeHidden();
    await expect(button(view, "載入舊版至草稿")).toBeHidden();
    expect(await view.getByRole("link",{name:"開啟原紀錄"}).getAttribute("href")).toBe(href.split("&")[0]);
    expect(await view.evaluate(key => sessionStorage.getItem(key), storageKey)).toBe("另一個裝置的草稿");
    expect(requests.sort()).toEqual(["GET " + endpoint + "/revisions/1","GET " + endpoint + "/revisions/2"]);
    expect(await view.evaluate(() => document.documentElement.scrollWidth)).toBe(360);

    const invalid = new URL(href);
    invalid.searchParams.set("compare","1,1");
    await view.goto(invalid.href);
    await expect(view.locator("#history-status")).toContainText("對照連結格式有誤");
    expect(requests).toHaveLength(2);

    invalid.searchParams.set("compare","1,99");
    await view.goto(invalid.href);
    await expect(view.locator("#history-status")).toHaveText("找不到連結指定的版本，請確認版號。");
    await expect(button(view,"重新讀取兩版")).toBeVisible();
    await expect(view.locator("#history-comparison")).toBeHidden();
    expect((await request.get(endpoint)).headers()["handoff-revision"]).toBe("4");
  } finally {
    await other.close();
  }
});
