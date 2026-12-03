import { openReview, closeReview, readReviewChoices } from "./merge-review.js";
import { revisionHistory } from "./revision-history.js";

const $ = id => document.getElementById(id);
const draft = $("draft");
const save = $("save");
const notesPath = new URL("api/notes", location.href).pathname;
const params = new URLSearchParams(location.search);
const noteId = params.get("note");
const readOnly = params.has("compare");
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const limit = 16_384;
const encoder = new TextEncoder();

let endpoint = noteId === null ? null : notesPath + "/" + encodeURIComponent(noteId);
const draftKey = id => "handoff-desk:draft:v1:" + (id?.toLowerCase() ?? "new");
let storageKey = draftKey(noteId);
let base = null;
let latest = null;
let busy = false;
let verified = false;
let recovering = false;
let reviewChoices = [];

function comparisonPair() {
  if (params.getAll("compare").length !== 1 || params.getAll("note").length !== 1 || !uuid.test(noteId ?? "")) return null;
  const pair = params.get("compare");
  if (!/^[1-9][0-9]{0,15},[1-9][0-9]{0,15}$/.test(pair)) return null;
  const [left, right] = pair.split(",").map(Number);
  return Number.isSafeInteger(left) && Number.isSafeInteger(right) && left !== right ? [left, right] : null;
}

function noteLink(pair) {
  const url = new URL(location.href);
  url.search = new URLSearchParams({ note:url.searchParams.get("note") });
  if (pair) url.searchParams.set("compare", pair.join(","));
  url.hash = "";
  return url.href;
}

const historyPanel = revisionHistory({
  read, readOnly, comparisonLink: (left, right) => noteLink([left, right]),
  quoteKey: () => storageKey.replace(":draft:", ":quote:"),
  canStage: () => verified && !busy && !hasDraft(),
  matchesEditor: candidate => candidate.text === base?.text,
  stage: candidate => {
    draft.value = candidate.text;
    rememberDraft();
    render();
    status(`已把第 ${candidate.rev} 版載入草稿。`);
    draft.focus();
  }
});

function status(message) {
  $("status").textContent = message;
}

function hasDraft() {
  return recovering || latest !== null || draft.value !== (base?.text ?? "");
}

function restoreDraft() {
  try {
    const stored = JSON.parse(sessionStorage.getItem(storageKey));
    if (!stored || typeof stored.text !== "string") return;
    if (endpoint) {
      const saved = stored.base;
      if (!saved || typeof saved.text !== "string" || typeof saved.tag !== "string" ||
          !/^(?:W\/)?"[\da-f]{32}"$/i.test(saved.tag) ||
          !Number.isSafeInteger(saved.rev) || saved.rev < 1) return;
      base = saved;
      recovering = true;
    } else if (stored.base !== null) {
      return;
    }
    draft.value = stored.text;
    if (endpoint) reviewChoices = readReviewChoices(stored.review);
  } catch {
    // Storage is optional in browsers that block it or discard a session.
  }
}

function rememberDraft() {
  const dirty = hasDraft();
  try {
    if (dirty) sessionStorage.setItem(storageKey, JSON.stringify({ text: draft.value, base,
      ...(reviewChoices.length ? { review: reviewChoices } : {}) }));
    else sessionStorage.removeItem(storageKey);
    $("recovery-warning").hidden = true;
  } catch {
    $("recovery-warning").hidden = !dirty;
  }
}

function render() {
  const bytes = encoder.encode(draft.value).length;
  const canEdit = !endpoint || Boolean(base);
  draft.disabled = busy || !canEdit;
  save.disabled = busy || !$("review").hidden || !canEdit || (endpoint && !verified) || bytes === 0 || bytes > limit ||
    (base && !latest && draft.value === base.text);
  save.textContent = latest ? "儲存合併結果" : base ? "儲存修改" : "建立紀錄";
  $("count").textContent = bytes.toLocaleString("en-US") + " / 16,384 位元組";
  $("version").textContent = base ? "第 " + base.rev + " 版" : endpoint ? "既有紀錄" : "新紀錄";
  $("shared").hidden = !base;
  $("shared").href = location.href;
  $("retry").disabled = busy;
  $("preview").disabled = busy;
  $("conflict").hidden = !latest;
  $("review-resume").hidden = !reviewChoices.length;
  historyPanel.sync(Boolean(base && verified));
  if (latest) {
    $("base-label").textContent = "編輯依據 · 第 " + base.rev + " 版";
    $("base-text").textContent = base.text;
    $("latest-label").textContent = "伺服器最新 · 第 " + latest.rev + " 版";
    $("latest-text").textContent = latest.text;
  }
}

function version(response, text) {
  const tag = response.headers.get("handoff-etag") ?? response.headers.get("etag");
  const rev = Number(response.headers.get("handoff-revision"));
  if (!tag || !Number.isSafeInteger(rev) || rev < 1) throw new Error("版本資訊不完整。");
  return { text, tag, rev };
}

async function read(revision, signal) {
  const path = revision === undefined ? endpoint : endpoint + "/revisions/" + revision;
  const response = await fetch(path, { cache: "no-store", signal });
  if (response.status === 404) {
    const message = revision === undefined ? "找不到這份交班紀錄，請確認網址。" :
      readOnly ? "找不到連結指定的版本，請確認版號。" : "找不到這個版本，請更新版本列表。";
    throw new Error(message);
  }
  if (!response.ok) throw new Error("無法讀取紀錄，請稍後重試。");
  const text = await response.text();
  return version(response, text.replace(/\r\n?/g, "\n"));
}

function showSharedGuide() {
  $("guide").textContent = "在新分頁開啟同一份紀錄，即可模擬另一位接班者編輯。";
}

function showConflict(message) {
  status(message);
  $("guide").textContent = "請往下查看版本對照。編輯區仍保有你剛才送出的文字。";
}

function focusAfterRequest(origin, target) {
  if (origin && (document.activeElement === origin || document.activeElement === document.body)) {
    target.focus();
  }
}

async function openNote() {
  const retry = $("retry");
  const origin = document.activeElement === retry ? retry : null;
  busy = true;
  render();
  try {
    const current = await read();
    const retained = base !== null && hasDraft() && draft.value !== current.text;
    recovering = false;
    verified = true;
    showSharedGuide();
    if (retained && base.tag !== current.tag) {
      latest = current;
      showConflict("已復原草稿，伺服器有更新的版本");
    } else {
      base = current;
      latest = null;
      reviewChoices = [];
      if (!retained) draft.value = current.text;
      status(retained ? "已復原草稿" : "已載入第 " + base.rev + " 版");
    }
    rememberDraft();
    $("retry").hidden = true;
  } catch (error) {
    const message = error instanceof TypeError ? "連線失敗，請重新讀取。" : error.message;
    status(hasDraft() ? message + " 草稿已保留。" : message);
    $("retry").hidden = false;
  } finally {
    busy = false;
    render();
    focusAfterRequest(origin, latest ? $("comparison") : verified ? draft : retry);
  }
}

save.addEventListener("click", async () => {
  if (readOnly || save.disabled) return;
  const origin = document.activeElement === save ? save : null;
  let target = save;
  busy = true;
  render();
  const reviewed = latest || base;
  const text = draft.value;
  const headers = { "Content-Type": "text/plain;charset=utf-8" };
  if (reviewed) headers["If-Match"] = reviewed.tag;
  try {
    const response = await fetch(endpoint || notesPath, {
      method: reviewed ? "PUT" : "POST", headers, body: text
    });
    if (response.status === 412 && reviewed) {
      const newer = await read();
      base = reviewed;
      latest = newer;
      reviewChoices = [];
      rememberDraft();
      showConflict("有更新的版本，草稿已保留");
      target = $("comparison");
      return;
    }
    if (!response.ok) throw new Error("儲存失敗，請稍後重試。");
    const saved = version(response, text);
    let createdId = null;
    if (!endpoint) {
      const path = response.headers.get("location") || "";
      const prefix = [notesPath + "/", "/notes/"].find(value => path.startsWith(value));
      createdId = prefix ? path.slice(prefix.length) : "";
      if (!uuid.test(createdId)) throw new Error("伺服器未提供有效的紀錄網址。");
      history.replaceState(null, "", "?note=" + createdId);
      endpoint = notesPath + "/" + createdId;
    }
    base = saved;
    latest = null;
    reviewChoices = [];
    verified = true;
    rememberDraft();
    if (createdId) storageKey = draftKey(createdId);
    status("已儲存第 " + saved.rev + " 版");
    showSharedGuide();
    target = draft;
  } catch (error) {
    status(error instanceof TypeError ? "連線中斷，請確認連線後重試。" : error.message);
  } finally {
    busy = false;
    render();
    focusAfterRequest(origin, target);
  }
});

draft.addEventListener("input", () => {
  if (readOnly) return;
  if (!$("review").hidden) closeReview();
  reviewChoices = [];
  rememberDraft();
  render();
  if (encoder.encode(draft.value).length > limit) status("內容超過 16,384 位元組，請縮短文字。");
  else if (endpoint && !verified) status("草稿已保留，請重新讀取紀錄後再儲存。");
  else if (latest) status("正在編輯合併草稿");
  else status(draft.value === (base?.text ?? "") ? "目前沒有修改" : "有尚未儲存的內容");
});
window.addEventListener("beforeunload", event => {
  if (hasDraft()) {
    event.preventDefault();
    event.returnValue = "";
  }
});
$("retry").addEventListener("click", openNote);
$("resume").addEventListener("click", () => draft.focus());
$("preview").addEventListener("click", () => {
  if (busy || !latest) return;
  try {
    openReview(base.text, draft.value, latest.text, reviewChoices, choices => {
      reviewChoices = choices;
      rememberDraft();
    }, text => {
      base = latest;
      latest = null;
      reviewChoices = [];
      draft.value = text;
      rememberDraft();
      closeReview();
      render();
      if (encoder.encode(text).length > limit) status("合併結果超過 16,384 位元組，請縮短文字。");
      else if (!text.length) status("合併結果為空白，請輸入交班內容。");
      else status(text === base.text ? "與已儲存版本相同" : "合併結果已放入草稿");
      showSharedGuide();
      draft.focus();
    });
    render();
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    reviewChoices = [];
    rememberDraft();
    render();
    status("兩版差異過大，請依版本對照手動整合。");
  }
});
$("discard").addEventListener("click", () => {
  closeReview();
  reviewChoices = [];
  rememberDraft();
  render();
  $("preview").focus();
});
if (readOnly) {
  $("desk-title").textContent = "交班版本對照";
  $("editor").hidden = true;
  const pair = comparisonPair();
  if (pair) {
    $("shared").textContent = "開啟原紀錄";
    $("shared").href = noteLink();
    $("shared").hidden = false;
  }
  historyPanel.openShared(pair);
} else if (noteId === null) {
  restoreDraft();
  status(hasDraft() ? "已復原尚未建立的草稿" : "等待建立");
  render();
} else if (!uuid.test(noteId)) {
  status("紀錄網址格式有誤");
  $("guide").textContent = "請向提供連結的人確認完整網址。";
  render();
} else {
  restoreDraft();
  openNote();
}
