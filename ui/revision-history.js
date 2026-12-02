import { diffLines } from "../modules/draft-weave/merge.mjs";
import { quoteLocation } from "./quote-location.js";

const pageSize = 20;

export function revisionHistory({ read, canStage, matchesEditor, stage, quoteKey }) {
  const get = name => document.getElementById("history-" + name);
  const toggle = get("toggle"), panel = get("panel"), versions = get("version");
  const newer = get("newer"), older = get("older"), stageButton = get("stage");
  const message = get("status"), comparison = get("comparison");
  const pin = get("pin"), latest = get("latest"), diff = get("diff");
  let head = null, pinned = null, selected = null, compared = null, top = 0, active = null;
  let diffReady = false;
  let preferredRevision = 0;
  const selectedText = get("selected-text");
  const showQuote = quoteLocation({
    source: selectedText, output: get("head-text"), locate: get("locate"), clear: get("clear-quote"),
    status: get("quote-status"), storageKey: quoteKey, selected: () => selected, head: () => compared,
  });

  function sync(available) {
    if (available !== undefined) document.getElementById("revision-history").hidden = !available;
    const different = selected && head && selected.rev < head.rev;
    const editable = canStage();
    pin.disabled = !selected || selected.rev === pinned?.rev;
    latest.hidden = !pinned;
    latest.disabled = !selected;
    stageButton.disabled = !different || !editable || matchesEditor(selected);
    get("stage-hint").hidden = !different || editable;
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
    comparison.hidden = diff.hidden = false;
    diffReady = false;
    showDiff();
    message.textContent = selected.text === compared.text ? "兩版內容相同。" : "兩版內容有差異。";
    sync();
  }

  async function choose() {
    if (!head || !versions.value) return;
    const revision = preferredRevision = Number(versions.value);
    const signal = begin();
    try {
      const value = revision === head.rev ? head : revision === pinned?.rev ? pinned : await read(revision, signal);
      if (signal.aborted) return;
      if (value.rev !== revision) throw Error("伺服器回傳的版號與選取版本不符。");
      selected = value;
      get("selected-title").textContent = `已選第 ${selected.rev} 版`;
      selectedText.value = selected.text;
      selectedText.setSelectionRange(0, 0);
      showCompared();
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
  return { sync };
}
