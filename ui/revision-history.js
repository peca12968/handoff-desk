import { diffLines } from "../modules/draft-weave/merge.mjs";
import { quoteLocation } from "./quote-location.js";

const pageSize = 20;

export function revisionHistory({ read, canStage, matchesEditor, stage, quoteKey, readOnly, comparisonLink }) {
  const get = name => document.getElementById("history-" + name);
  const toggle = get("toggle"), panel = get("panel"), versions = get("version");
  const newer = get("newer"), older = get("older"), stageButton = get("stage");
  const message = get("status"), comparison = get("comparison");
  const pin = get("pin"), latest = get("latest"), diff = get("diff");
  let head = null, pinned = null, selected = null, compared = null, top = 0, active = null;
  let diffReady = false;
  let preferredRevision = 0;
  const selectedText = get("selected-text");
  const retryPair = get("retry-pair"), share = get("share"), shareLink = get("share-link");
  const shareUrl = get("share-url"), copyStatus = get("copy-status");
  const showQuote = readOnly ? () => { get("head-text").textContent = compared.text; } : quoteLocation({
    source: selectedText, output: get("head-text"), locate: get("locate"), clear: get("clear-quote"),
    status: get("quote-status"), storageKey: quoteKey, selected: () => selected, head: () => compared,
  });

  function sync(available) {
    if (available !== undefined) document.getElementById("revision-history").hidden = !available;
    const different = selected && head && selected.rev < head.rev;
    const editable = !readOnly && canStage();
    pin.disabled = !selected || selected.rev === pinned?.rev;
    latest.hidden = !pinned;
    latest.disabled = !selected;
    stageButton.disabled = !different || !editable || matchesEditor(selected);
    get("stage-hint").hidden = readOnly || !different || editable;
    share.hidden = readOnly || !selected || !compared || selected.rev === compared.rev;
  }

  function begin() {
    active?.abort();
    active = new AbortController();
    selected = compared = null;
    comparison.hidden = diff.hidden = true;
    message.textContent = "正在讀取版本…";
    sync();
    return active.signal;
  }

  function fail(error, signal) {
    if (!signal.aborted) message.textContent = error instanceof TypeError ? "連線失敗，請更新版本列表。" : error.message;
  }


  function element(tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  }

  function showDiff() {
    if (!diff.open || !selected || !compared || diffReady) return;
    diffReady = true;
    const rows = get("diff-blocks");
    rows.replaceChildren();
    try {
      const blocks = diffLines(selected.text, compared.text);
      get("diff-status").textContent = blocks.length ? blocks.length + " 段差異" : "兩版文字完全相同。";
      rows.replaceChildren(...blocks.map(({ original, revised }) => {
        const row = document.createElement("li");
        const columns = document.createElement("div");
        columns.className = "columns";
        for (const [label, side, revision] of [["選取版", original, selected.rev], ["對照版", revised, compared.rev]]) {
          const part = document.createElement("section");
          part.append(element("strong", label + " · 第 " + revision + " 版"),
            element("p", "第 " + side.line + " 行起 · " + side.count + " 行"));
          if (side.count) part.append(element("pre", side.text));
          columns.append(part);
        }
        row.append(columns);
        return row;
      }));
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      get("diff-status").textContent = "差異段落超過逐行比較上限，可在上方查看兩版全文。";
    }
  }

  function showCompared() {
    compared = pinned ?? head;
    get("head-title").textContent = `對照第 ${compared.rev} 版`;
    get("reference").textContent = pinned ? `已固定第 ${pinned.rev} 版作為對照。` : "";
    showQuote();
    if (!readOnly) shareLink.href = comparisonLink(selected.rev, compared.rev);
    shareUrl.hidden = true;
    copyStatus.textContent = "";
    comparison.hidden = diff.hidden = false;
    diffReady = false;
    showDiff();
    message.textContent = selected.text === compared.text ? "兩版內容相同。" : "兩版內容有差異。";
    sync();
  }

  function showSelected(value) {
    selected = value;
    get("selected-title").textContent = `已選第 ${selected.rev} 版`;
    selectedText.value = selected.text;
    selectedText.setSelectionRange(0, 0);
    showCompared();
  }

  async function choose() {
    if (!head || !versions.value) return;
    const revision = preferredRevision = Number(versions.value);
    const signal = begin();
    try {
      const value = revision === head.rev ? head : revision === pinned?.rev ? pinned : await read(revision, signal);
      if (signal.aborted) return;
      if (value.rev !== revision) throw Error("伺服器回傳的版號與選取版本不符。");
      showSelected(value);
    } catch (error) { fail(error, signal); }
  }

  function showPage(topRevision, selectRevision = topRevision) {
    top = topRevision;
    const bottom = Math.max(1, top - pageSize + 1);
    versions.replaceChildren(...Array.from({ length: top - bottom + 1 }, (_, index) => {
      const revision = top - index;
      return new Option(`第 ${revision} 版`, String(revision));
    }));
    versions.value = String(selectRevision);
    versions.disabled = false;
    newer.disabled = top === head.rev;
    older.disabled = bottom === 1;
    get("range").textContent = `第 ${bottom}–${top} 版`;
    choose();
  }

  async function refresh() {
    const keep = pinned ? preferredRevision : 0;
    head = null;
    versions.replaceChildren();
    versions.disabled = newer.disabled = older.disabled = true;
    get("range").textContent = "";
    const signal = begin();
    try {
      const current = await read(undefined, signal);
      if (signal.aborted) return;
      head = current;
      const revision = keep > 0 && keep <= head.rev ? keep : Math.max(1, head.rev - 1);
      const pageTop = head.rev - Math.floor((head.rev - revision) / pageSize) * pageSize;
      showPage(pageTop, revision);
    } catch (error) { fail(error, signal); }
  }

  function openShared(pair) {
    document.getElementById("history-title").textContent = "唯讀版本對照";
    for (const control of document.querySelectorAll(".history-editor-only")) control.hidden = true;
    toggle.hidden = true;
    sync(true);
    panel.hidden = false;
    if (!pair) {
      message.textContent = "對照連結格式有誤，請確認紀錄網址與兩個不同版號。";
      return;
    }
    const [left, right] = pair;
    async function loadPair() {
      const signal = begin();
      retryPair.hidden = true;
      try {
        const [a, b] = await Promise.all([read(left, signal), read(right, signal)]);
        if (signal.aborted) return;
        if (a.rev !== left || b.rev !== right) throw Error("伺服器回傳的版號與連結不符。");
        pinned = b;
        diff.open = true;
        showSelected(a);
      } catch (error) {
        if (signal.aborted) return;
        message.textContent = error instanceof TypeError ? "連線失敗，請重讀這兩版。" : error.message;
        retryPair.hidden = false;
      }
    }
    retryPair.onclick = loadPair;
    loadPair();
  }

  get("copy").addEventListener("click", async () => {
    if (share.hidden) return;
    const href = shareLink.href;
    try {
      await navigator.clipboard.writeText(href);
      if (!share.hidden && shareLink.href === href) copyStatus.textContent = "已複製唯讀對照連結。";
    } catch {
      if (share.hidden || shareLink.href !== href) return;
      shareUrl.value = href;
      shareUrl.hidden = false;
      shareUrl.select();
      copyStatus.textContent = "已選取連結，可手動複製。";
    }
  });

  toggle.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    toggle.textContent = panel.hidden ? "查看版本歷史" : "收合版本歷史";
    if (panel.hidden) active?.abort();
    else refresh();
  });
  pin.addEventListener("click", () => {
    if (!selected) return;
    pinned = selected;
    showCompared();
    versions.focus();
  });
  latest.addEventListener("click", () => {
    if (!selected) return;
    pinned = null;
    showCompared();
    versions.focus();
  });
  diff.addEventListener("toggle", showDiff);
  versions.addEventListener("change", choose);
  get("refresh").addEventListener("click", refresh);
  newer.addEventListener("click", () => showPage(Math.min(head.rev, top + pageSize)));
  older.addEventListener("click", () => showPage(top - pageSize));
  stageButton.addEventListener("click", () => {
    if (!stageButton.disabled && canStage() && !matchesEditor(selected)) stage(selected);
  });
  return { sync, openShared };
}
