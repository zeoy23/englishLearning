"use strict";

const $ = (selector) => document.querySelector(selector);
const {
  createId,
  getSegmentPlaybackAction,
  getVisibleWaveRange,
  normalizeSegments,
  shouldActivateSegmentCard,
} = window.TingjianCore;

const audio = $("#audio");
const canvas = $("#waveform");
const context = canvas.getContext("2d");
const waveScroll = $("#wave-scroll");
const waveTrack = $("#wave-track");
const fileInput = $("#file-input");
const uploadButton = $("#upload-button");
const emptyUpload = $("#empty-upload");
const transcribeButton = $("#transcribe-button");
const playButton = $("#play-button");
const backButton = $("#back-button");
const forwardButton = $("#forward-button");
const markButton = $("#mark-button");
const markTitle = $("#mark-title");
const markHelp = $("#mark-help");
const markSymbol = $("#mark-symbol");
const loopButton = $("#loop-button");
const rateSelect = $("#playback-rate");
const segmentContainer = $("#segments");
const favoritesFilter = $("#favorites-filter");
const library = $("#audio-library");
const libraryScrim = $("#library-scrim");
const libraryToggle = $("#library-toggle");
const loginScreen = $("#login-screen");
const loginForm = $("#login-form");
const loginPassword = $("#login-password");
const loginButton = $("#login-button");
const loginStatus = $("#login-status");
const legacyMigrateButton = $("#legacy-migrate");

const DB_NAME = "tingjian-english";
const DB_VERSION = 2;
const AUDIO_STORE = "audio";
const PROJECT_STORE = "projects";
const MIN_PIXELS_PER_SECOND = 12;
const MAX_PIXELS_PER_SECOND = 72;

let audioUrl = "";
let audioBlob = null;
let fileName = "";
let projectId = "";
let projectRevision = 0;
let duration = 0;
let peaks = [];
let segments = [];
let markStart = null;
let activeSegmentId = null;
let loopEnabled = true;
let favoritesOnly = false;
let revealed = new Set();
let pixelsPerSecond = 32;
let loadVersion = 0;
let saveTimer = 0;
let pendingSave = null;
let saveLoop = null;
let initialized = false;
let followPlayhead = true;
let wavePointer = null;
let drawFrame = 0;

function formatTime(value, precise = false) {
  if (!Number.isFinite(value)) return precise ? "00:00.0" : "00:00";
  const minutes = Math.floor(value / 60);
  const seconds = value % 60;
  return `${String(minutes).padStart(2, "0")}:${seconds
    .toFixed(precise ? 1 : 0)
    .padStart(precise ? 4 : 2, "0")}`;
}

function formatBytes(value) {
  if (!Number.isFinite(value) || value <= 0) return "";
  if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} KB`;
  return `${(value / 1024 / 1024).toFixed(value < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function setStatus(message) {
  $("#status p").textContent = message;
}

class ApiError extends Error {
  constructor(message, status, detail = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

function detailMessage(detail, fallback) {
  if (typeof detail === "string" && detail) return detail;
  if (detail && typeof detail.message === "string") return detail.message;
  return fallback;
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.json !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(path, {
    ...options,
    headers,
    body: options.json === undefined ? options.body : JSON.stringify(options.json),
    credentials: "same-origin",
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    if (response.status === 401) showLogin("登录已失效，请重新登录");
    throw new ApiError(
      detailMessage(payload?.detail, `请求失败（${response.status}）`),
      response.status,
      payload?.detail,
    );
  }
  return payload;
}

function showLogin(message = "") {
  audio.pause();
  closeLibrary({ restoreFocus: false });
  loginScreen.hidden = false;
  loginStatus.textContent = message;
  window.setTimeout(() => loginPassword.focus(), 0);
}

function hideLogin() {
  loginScreen.hidden = true;
  loginStatus.textContent = "";
  loginPassword.value = "";
}

function segmentKey(id) {
  return `tingjian:segments:${id}`;
}

function openLegacyDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(AUDIO_STORE)) {
        database.createObjectStore(AUDIO_STORE, { keyPath: "id" });
      }
      if (!database.objectStoreNames.contains(PROJECT_STORE)) {
        database.createObjectStore(PROJECT_STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function runLegacyStoreRequest(storeName, operation) {
  const database = await openLegacyDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, "readonly");
      const request = operation(transaction.objectStore(storeName));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

function readLegacySegments(id) {
  const serialized = localStorage.getItem(segmentKey(id));
  if (serialized === null) return null;
  try {
    return JSON.parse(serialized);
  } catch {
    return null;
  }
}

function persistSegments({ immediate = false } = {}) {
  if (!projectId) return;
  pendingSave = {
    projectId,
    revision: projectRevision,
    duration,
    segments: normalizeSegments(segments),
  };
  window.clearTimeout(saveTimer);
  if (immediate) void flushProjectSave();
  else saveTimer = window.setTimeout(() => void flushProjectSave(), 240);
}

async function flushProjectSave() {
  window.clearTimeout(saveTimer);
  if (saveLoop) return saveLoop;
  saveLoop = (async () => {
    while (pendingSave) {
      const snapshot = pendingSave;
      pendingSave = null;
      $("#save-state").textContent = "正在保存…";
      try {
        const payload = await api(`/api/projects/${encodeURIComponent(snapshot.projectId)}/state`, {
          method: "PUT",
          json: {
            revision: snapshot.revision,
            duration: snapshot.duration,
            segments: snapshot.segments,
          },
        });
        if (snapshot.projectId === projectId) {
          projectRevision = Number(payload.project.revision);
        }
        if (pendingSave?.projectId === snapshot.projectId) {
          pendingSave.revision = Number(payload.project.revision);
        }
        $("#save-state").textContent = "已保存到私人服务器";
      } catch (error) {
        $("#save-state").textContent = "尚未保存";
        if (error instanceof ApiError && error.status === 409) {
          pendingSave = null;
          setStatus("这段音频已在另一台设备更新。请从资料库重新打开，避免覆盖新内容");
        } else {
          pendingSave = snapshot;
          setStatus(error instanceof Error ? `保存失败：${error.message}` : "保存失败，请检查网络");
        }
        break;
      }
    }
  })().finally(() => {
    saveLoop = null;
  });
  return saveLoop;
}

function requestWaveDraw() {
  if (drawFrame) return;
  drawFrame = window.requestAnimationFrame(() => {
    drawFrame = 0;
    drawWaveform();
  });
}

function updateWaveGeometry() {
  const viewportWidth = Math.max(1, waveScroll.clientWidth);
  const totalWidth = duration
    ? Math.max(viewportWidth, Math.ceil(duration * pixelsPerSecond))
    : viewportWidth;
  waveTrack.style.width = `${totalWidth}px`;
  canvas.style.width = `${viewportWidth}px`;
  waveScroll.classList.toggle("scrollable", totalWidth > viewportWidth + 1);
  requestWaveDraw();
}

function drawWaveform() {
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(1, rect.width);
  const height = Math.max(1, rect.height);
  const ratio = window.devicePixelRatio || 1;
  const bitmapWidth = Math.max(1, Math.round(width * ratio));
  const bitmapHeight = Math.max(1, Math.round(height * ratio));
  if (canvas.width !== bitmapWidth || canvas.height !== bitmapHeight) {
    canvas.width = bitmapWidth;
    canvas.height = bitmapHeight;
  }
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);

  if (!duration) {
    const values = Array.from(
      { length: Math.ceil(width / 5) },
      (_, index) => 0.18 + Math.abs(Math.sin(index * 0.24) * Math.cos(index * 0.07)) * 0.46,
    );
    values.forEach((peak, index) => {
      const barHeight = Math.max(3, peak * height * 0.72);
      context.fillStyle = "#d6d8d0";
      context.fillRect(index * 5, height / 2 - barHeight / 2, 3, barHeight);
    });
    $("#wave-range").textContent = "拖动波形左右查看";
    return;
  }

  const range = getVisibleWaveRange({
    duration,
    pixelsPerSecond,
    scrollLeft: waveScroll.scrollLeft,
    viewportWidth: width,
  });
  const visibleDuration = Math.max(0.001, range.end - range.start);
  const values = peaks.length ? peaks : [0.2];
  const barStep = 4;
  for (let x = 0; x < width; x += barStep) {
    const time = range.start + (x / width) * visibleDuration;
    const peakIndex = Math.min(
      values.length - 1,
      Math.max(0, Math.floor((time / duration) * values.length)),
    );
    const barHeight = Math.max(3, values[peakIndex] * height * 0.72);
    context.fillStyle = time <= audio.currentTime ? "#5a6f58" : "#d6d8d0";
    context.fillRect(x, height / 2 - barHeight / 2, 2, barHeight);
  }

  segments.forEach((segment) => {
    if (segment.end < range.start || segment.start > range.end) return;
    const x = ((segment.start - range.start) / visibleDuration) * width;
    const segmentWidth = ((segment.end - segment.start) / visibleDuration) * width;
    context.fillStyle =
      segment.id === activeSegmentId ? "rgba(226,113,72,.22)" : "rgba(90,111,88,.10)";
    context.fillRect(Math.max(0, x), 0, Math.max(segmentWidth, 2), height);
  });

  if (markStart !== null && markStart >= range.start && markStart <= range.end) {
    const x = ((markStart - range.start) / visibleDuration) * width;
    context.strokeStyle = "#df7048";
    context.lineWidth = 2;
    context.beginPath();
    context.moveTo(x, 0);
    context.lineTo(x, height);
    context.stroke();
  }

  if (audio.currentTime >= range.start && audio.currentTime <= range.end) {
    const playhead = ((audio.currentTime - range.start) / visibleDuration) * width;
    context.strokeStyle = "#223128";
    context.lineWidth = 2;
    context.beginPath();
    context.moveTo(playhead, 0);
    context.lineTo(playhead, height);
    context.stroke();
  }
  $("#wave-range").textContent = `${formatTime(range.start)}–${formatTime(
    range.end,
  )} / ${formatTime(duration)} · 按住左右拖动`;
}

async function decodeWaveform(blob, version) {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return;
  const audioContext = new AudioContextClass();
  try {
    const buffer = await blob.arrayBuffer();
    const decoded = await audioContext.decodeAudioData(buffer.slice(0));
    if (version !== loadVersion) return;
    const channel = decoded.getChannelData(0);
    const count = Math.min(16000, Math.max(900, Math.ceil(decoded.duration * 12)));
    const block = Math.max(1, Math.floor(channel.length / count));
    const values = Array.from({ length: count }, (_, index) => {
      let maximum = 0;
      const start = index * block;
      const end = Math.min(start + block, channel.length);
      for (let cursor = start; cursor < end; cursor += 1) {
        maximum = Math.max(maximum, Math.abs(channel[cursor]));
      }
      return maximum;
    });
    const ceiling = Math.max(...values, 0.01);
    peaks = values.map((value) => value / ceiling);
    if (!duration && decoded.duration) {
      duration = decoded.duration;
      $("#duration").textContent = formatTime(duration, true);
      updateWaveGeometry();
      renderSegments();
    } else {
      requestWaveDraw();
    }
  } catch {
    if (version === loadVersion) {
      peaks = [];
      requestWaveDraw();
    }
  } finally {
    await audioContext.close();
  }
}

async function fetchProjectAudio(project) {
  const response = await fetch(`/api/projects/${encodeURIComponent(project.id)}/audio`, {
    credentials: "same-origin",
  });
  if (response.status === 401) {
    showLogin("登录已失效，请重新登录");
    throw new ApiError("请先登录", 401);
  }
  if (!response.ok) throw new ApiError("没有成功读取服务器上的音频", response.status);
  return response.blob();
}

async function setCurrentProject(project, suppliedBlob = null) {
  await flushProjectSave();
  if (pendingSave) {
    throw new Error("当前音频还有内容没有保存，请恢复网络后再切换");
  }
  const version = ++loadVersion;
  audio.pause();
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  const blob = suppliedBlob || (await fetchProjectAudio(project));
  audioUrl = URL.createObjectURL(blob);
  audioBlob = blob;
  fileName = project.name || "未命名音频";
  projectId = project.id;
  projectRevision = Number(project.revision) || 0;
  duration = Number(project.duration) || 0;
  peaks = [];
  markStart = null;
  activeSegmentId = null;
  revealed = new Set();
  favoritesOnly = false;
  waveScroll.scrollLeft = 0;
  followPlayhead = true;

  segments = normalizeSegments(project.segments);
  audio.src = audioUrl;
  $("#file-name").textContent = fileName;
  $("#duration").textContent = formatTime(duration, true);
  uploadButton.textContent = "＋ 导入音频";
  emptyUpload.hidden = true;
  transcribeButton.disabled = false;
  backButton.disabled = false;
  forwardButton.disabled = false;
  updateMarkButton();
  renderSegments();
  updateWaveGeometry();
  void decodeWaveform(blob, version);
  void refreshLibrary();
}

function updateMarkButton() {
  const waiting = markStart !== null;
  markButton.classList.toggle("waiting", waiting);
  markSymbol.textContent = waiting ? "■" : "●";
  markTitle.textContent = waiting ? "完成这个片段" : "标记这一刻";
  markHelp.textContent = waiting
    ? `起点 ${formatTime(markStart, true)} · 第二次点击：记录终点`
    : "第一次点击：记录起点";
}

function ensureTimeVisible(time, center = false) {
  if (!duration) return;
  const x = time * pixelsPerSecond;
  const left = waveScroll.scrollLeft;
  const width = waveScroll.clientWidth;
  if (center || x < left + width * 0.08 || x > left + width * 0.92) {
    waveScroll.scrollLeft = Math.max(0, x - width * (center ? 0.5 : 0.18));
  }
}

function mark() {
  if (!projectId) {
    fileInput.click();
    return;
  }
  if (markStart === null) {
    markStart = audio.currentTime;
    setStatus(`起点已标在 ${formatTime(markStart, true)}，继续播放到结尾`);
    updateMarkButton();
    requestWaveDraw();
    return;
  }
  if (Math.abs(audio.currentTime - markStart) < 0.25) {
    setStatus("这一段太短了，请继续播放一会儿再标记结尾");
    return;
  }
  const start = Math.min(markStart, audio.currentTime);
  const end = Math.max(markStart, audio.currentTime);
  segments.push({
    id: createId(),
    start,
    end,
    text: "",
    favorite: false,
  });
  markStart = null;
  persistSegments({ immediate: true });
  updateMarkButton();
  renderSegments();
  requestWaveDraw();
  setStatus(`已保存 ${formatTime(start, true)}–${formatTime(end, true)}，可以继续标下一段`);
}

function toggleSegmentPlayback(id) {
  const segment = segments.find((item) => item.id === id);
  if (!segment) return;
  const action = getSegmentPlaybackAction(activeSegmentId, id, audio.paused);
  if (action === "pause") {
    audio.pause();
    setStatus(`第 ${formatTime(segment.start, true)} 开始的片段已暂停`);
    return;
  }
  activeSegmentId = id;
  if (
    action === "start" ||
    audio.currentTime < segment.start ||
    audio.currentTime >= segment.end
  ) {
    audio.currentTime = segment.start;
  }
  followPlayhead = true;
  ensureTimeVisible(audio.currentTime, true);
  void audio.play();
  renderSegments();
  requestWaveDraw();
}

function nudge(id, edge, amount) {
  const segment = segments.find((item) => item.id === id);
  if (!segment) return;
  if (edge === "start") {
    segment.start = Math.max(0, Math.min(segment.end - 0.25, segment.start + amount));
  } else {
    segment.end = Math.min(duration, Math.max(segment.start + 0.25, segment.end + amount));
  }
  persistSegments();
  renderSegments();
  requestWaveDraw();
}

function createButton(text, className, handler, label) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = text;
  if (label) button.setAttribute("aria-label", label);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    handler();
  });
  return button;
}

function renderSegments() {
  segmentContainer.replaceChildren();
  const ordered = [...segments].sort((a, b) => a.start - b.start);
  const favoriteCount = ordered.filter((segment) => segment.favorite).length;
  const visibleSegments = favoritesOnly
    ? ordered.filter((segment) => segment.favorite)
    : ordered;
  $("#segment-summary").textContent = ordered.length
    ? `${ordered.length} 段${favoriteCount ? ` · ${favoriteCount} 个收藏` : ""}`
    : "";
  $("#file-detail").textContent = audioBlob
    ? `${formatTime(duration)} · ${ordered.length} 个片段`
    : "MP3、M4A 或 WAV";
  favoritesFilter.hidden = !ordered.length;
  favoritesFilter.classList.toggle("active", favoritesOnly);
  favoritesFilter.setAttribute("aria-pressed", String(favoritesOnly));
  favoritesFilter.textContent = favoritesOnly
    ? `♥ 全部片段 (${ordered.length})`
    : `♡ 只看收藏 (${favoriteCount})`;

  if (!ordered.length) {
    segmentContainer.append($("#empty-template").content.cloneNode(true));
    return;
  }
  if (!visibleSegments.length) {
    const empty = document.createElement("div");
    empty.className = "empty-favorites";
    empty.innerHTML = "<strong>还没有收藏片段</strong><span>点击片段右侧的 ♡ 即可收藏。</span>";
    segmentContainer.append(empty);
    return;
  }

  const list = document.createElement("div");
  list.className = "segment-list";
  visibleSegments.forEach((segment) => {
    const index = ordered.indexOf(segment);
    const isPlaying = segment.id === activeSegmentId && !audio.paused;
    const card = document.createElement("article");
    card.className = `segment-card${segment.id === activeSegmentId ? " active" : ""}${
      segment.favorite ? " favorite" : ""
    }`;
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", `${isPlaying ? "暂停" : "播放"}第 ${index + 1} 段`);
    card.addEventListener("click", () => toggleSegmentPlayback(segment.id));
    card.addEventListener("keydown", (event) => {
      if (shouldActivateSegmentCard(event.key, event.target === card)) {
        event.preventDefault();
        toggleSegmentPlayback(segment.id);
      }
    });

    const number = document.createElement("div");
    number.className = "segment-index";
    number.textContent = String(index + 1).padStart(2, "0");

    const main = document.createElement("div");
    main.className = "segment-main";
    const top = document.createElement("div");
    top.className = "segment-topline";

    const miniPlay = createButton(
      isPlaying ? "Ⅱ" : "▶",
      "mini-play",
      () => toggleSegmentPlayback(segment.id),
      `${isPlaying ? "暂停" : "播放"}第 ${index + 1} 段`,
    );
    const time = document.createElement("div");
    time.className = "segment-time";
    time.innerHTML = `<strong>${formatTime(segment.start, true)} — ${formatTime(
      segment.end,
      true,
    )}</strong><span>${(segment.end - segment.start).toFixed(1)} 秒</span>`;

    const actions = document.createElement("div");
    actions.className = "segment-actions";
    const favoriteButton = createButton(
      segment.favorite ? "♥" : "♡",
      `favorite-button${segment.favorite ? " active" : ""}`,
      () => {
        segment.favorite = !segment.favorite;
        persistSegments({ immediate: true });
        renderSegments();
        void refreshLibrary();
      },
      `${segment.favorite ? "取消收藏" : "收藏"}第 ${index + 1} 段`,
    );
    favoriteButton.setAttribute("aria-pressed", String(segment.favorite));
    actions.append(
      favoriteButton,
      createButton(
        revealed.has(segment.id) ? "隐藏原文" : "跟读后揭晓",
        "reveal",
        () => {
          if (revealed.has(segment.id)) revealed.delete(segment.id);
          else revealed.add(segment.id);
          renderSegments();
        },
      ),
      createButton(
        "×",
        "delete",
        () => {
          segments = segments.filter((item) => item.id !== segment.id);
          revealed.delete(segment.id);
          if (activeSegmentId === segment.id) {
            audio.pause();
            activeSegmentId = null;
          }
          persistSegments({ immediate: true });
          renderSegments();
          requestWaveDraw();
          void refreshLibrary();
        },
        "删除片段",
      ),
    );
    top.append(miniPlay, time, actions);

    const nudgeRow = document.createElement("div");
    nudgeRow.className = "nudge";
    nudgeRow.addEventListener("click", (event) => event.stopPropagation());
    const nudgeLabel = document.createElement("span");
    nudgeLabel.textContent = "微调边界";
    nudgeRow.append(
      nudgeLabel,
      createButton("起点 −0.2", "", () => nudge(segment.id, "start", -0.2)),
      createButton("起点 +0.2", "", () => nudge(segment.id, "start", 0.2)),
      createButton("终点 −0.2", "", () => nudge(segment.id, "end", -0.2)),
      createButton("终点 +0.2", "", () => nudge(segment.id, "end", 0.2)),
    );
    main.append(top, nudgeRow);

    if (revealed.has(segment.id)) {
      const panel = document.createElement("div");
      panel.className = "transcript";
      panel.addEventListener("click", (event) => event.stopPropagation());
      const label = document.createElement("label");
      const textareaId = `transcript-${segment.id}`;
      label.htmlFor = textareaId;
      label.textContent = "原文 / 你的修正";
      const textarea = document.createElement("textarea");
      textarea.id = textareaId;
      textarea.rows = 2;
      textarea.value = segment.text;
      textarea.placeholder = "点击页面上方“语音转文字”，也可以自己填写。";
      textarea.addEventListener("input", () => {
        segment.text = textarea.value;
        persistSegments();
      });
      panel.append(label, textarea);
      main.append(panel);
    }
    card.append(number, main);
    list.append(card);
  });
  segmentContainer.append(list);
}

async function transcribe() {
  if (!projectId || transcribeButton.disabled) return;
  transcribeButton.disabled = true;
  transcribeButton.textContent = "正在转写…";
  setStatus("正在转写整段音频，已有分段不会被改变…");
  try {
    const payload = await api(`/api/projects/${encodeURIComponent(projectId)}/transcribe`, {
      method: "POST",
    });
    if (!Array.isArray(payload.segments)) throw new Error("转写结果格式不正确");
    if (!segments.length) {
      segments = payload.segments.map((item) => ({
        id: createId(),
        start: Number(item.start),
        end: Number(item.end),
        text: String(item.text).trim(),
        favorite: false,
      }));
    } else {
      segments.forEach((segment) => {
        const text = payload.segments
          .filter((item) => Math.min(segment.end, item.end) > Math.max(segment.start, item.start))
          .map((item) => String(item.text).trim())
          .join(" ");
        if (text) segment.text = text;
      });
    }
    persistSegments({ immediate: true });
    renderSegments();
    setStatus("转写完成。文字仍然隐藏，跟读后再逐段揭晓");
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "暂时无法转写，请稍后再试");
  } finally {
    transcribeButton.disabled = false;
    transcribeButton.innerHTML = "<span>文</span> 语音转文字";
  }
}

function openLibrary() {
  library.classList.add("open");
  library.setAttribute("aria-hidden", "false");
  libraryScrim.hidden = false;
  libraryToggle.setAttribute("aria-expanded", "true");
  document.body.classList.add("library-open");
  void refreshLibrary();
  window.setTimeout(() => $("#library-close").focus(), 0);
}

function closeLibrary({ restoreFocus = true } = {}) {
  library.classList.remove("open");
  library.setAttribute("aria-hidden", "true");
  libraryScrim.hidden = true;
  libraryToggle.setAttribute("aria-expanded", "false");
  document.body.classList.remove("library-open");
  if (restoreFocus) libraryToggle.focus();
}

async function refreshLibrary() {
  const list = $("#library-list");
  try {
    const payload = await api("/api/projects");
    const projects = Array.isArray(payload.projects) ? payload.projects : [];
    list.replaceChildren();
    if (!projects.length) {
      const empty = document.createElement("div");
      empty.className = "library-empty";
      empty.innerHTML = "<strong>服务器上还没有音频</strong><span>导入后，手机和电脑都能看到。</span>";
      list.append(empty);
    }
    projects.forEach((project) => {
      const entry = document.createElement("div");
      entry.className = "library-entry";
      const item = document.createElement("button");
      item.type = "button";
      item.className = `library-item${project.id === projectId ? " active" : ""}`;
      const icon = document.createElement("span");
      icon.className = "library-item-icon";
      icon.textContent = project.id === projectId ? "▶" : "♫";
      const copy = document.createElement("span");
      copy.className = "library-item-copy";
      const name = document.createElement("strong");
      name.textContent = project.name || "未命名音频";
      const meta = document.createElement("small");
      meta.textContent = [
        formatBytes(Number(project.size)),
        `${Number(project.segmentCount) || 0} 个片段`,
        Number(project.favoriteCount) ? `${project.favoriteCount} 个收藏` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      copy.append(name, meta);
      item.append(icon, copy);
      item.addEventListener("click", async () => {
        closeLibrary({ restoreFocus: false });
        setStatus(`正在从服务器打开 ${project.name}…`);
        try {
          const detail = await api(`/api/projects/${encodeURIComponent(project.id)}`);
          await setCurrentProject(detail.project);
          setStatus("已切换音频，服务器上的片段和收藏已恢复");
        } catch (error) {
          setStatus(error instanceof Error ? error.message : "没有成功打开这段音频");
        }
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "library-item-delete";
      remove.textContent = "×";
      remove.setAttribute("aria-label", `从资料库移除 ${project.name}`);
      remove.addEventListener("click", async () => {
        if (!window.confirm(`确定从资料库移除“${project.name}”吗？重新导入同一文件可以恢复。`)) {
          return;
        }
        try {
          if (project.id === projectId) {
            await flushProjectSave();
            if (pendingSave) throw new Error("当前内容尚未保存，暂时不能删除");
          }
          await api(`/api/projects/${encodeURIComponent(project.id)}`, { method: "DELETE" });
          if (project.id === projectId) resetCurrentProject();
          await refreshLibrary();
          setStatus("音频已从资料库移除");
        } catch (error) {
          setStatus(error instanceof Error ? error.message : "没有成功删除音频");
        }
      });
      entry.append(item, remove);
      list.append(entry);
    });
    const totalBytes = projects.reduce((total, project) => total + (Number(project.size) || 0), 0);
    $("#library-storage").textContent = `私人服务器已保存 ${projects.length} 段音频 · ${formatBytes(
      totalBytes,
    ) || "0 KB"}`;
  } catch (error) {
    list.innerHTML = '<div class="library-empty"><strong>资料库暂时无法读取</strong></div>';
    if (!(error instanceof ApiError && error.status === 401)) {
      $("#library-storage").textContent = error instanceof Error ? error.message : "";
    }
  }
}

function resetCurrentProject() {
  ++loadVersion;
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  audioUrl = "";
  audioBlob = null;
  fileName = "";
  projectId = "";
  projectRevision = 0;
  window.clearTimeout(saveTimer);
  pendingSave = null;
  duration = 0;
  peaks = [];
  segments = [];
  markStart = null;
  activeSegmentId = null;
  revealed = new Set();
  $("#file-name").textContent = "还没有音频";
  $("#duration").textContent = formatTime(0, true);
  $("#current-time").textContent = formatTime(0, true);
  uploadButton.textContent = "＋ 上传 MP3";
  emptyUpload.hidden = false;
  transcribeButton.disabled = true;
  backButton.disabled = true;
  forwardButton.disabled = true;
  updateMarkButton();
  updateWaveGeometry();
  renderSegments();
}

async function importSelectedAudio() {
  const file = fileInput.files?.[0];
  if (!file) return;
  if (!file.type.startsWith("audio/") && !file.name.toLowerCase().endsWith(".mp3")) {
    setStatus("请选择 MP3、M4A、WAV 等音频文件");
    return;
  }
  setStatus("正在上传并保存到私人服务器…");
  try {
    await flushProjectSave();
    if (pendingSave) throw new Error("当前内容尚未保存，请恢复网络后再导入");
    const data = new FormData();
    data.append("audio", file, file.name);
    const payload = await api("/api/projects", { method: "POST", body: data });
    await setCurrentProject(payload.project, file);
    closeLibrary({ restoreFocus: false });
    setStatus(
      payload.duplicate
        ? "服务器上已有这段音频，已打开原来的片段和收藏"
        : "音频已保存到私人服务器。先听，不要急着看文字",
    );
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "没有成功把音频保存到服务器");
  } finally {
    fileInput.value = "";
  }
}

async function readLegacyData() {
  if (!window.indexedDB) return [];
  try {
    if (typeof indexedDB.databases === "function") {
      const databases = await indexedDB.databases();
      if (!databases.some((database) => database.name === DB_NAME)) return [];
    }
    const [audioRecords, projectRecords] = await Promise.all([
      runLegacyStoreRequest(AUDIO_STORE, (store) => store.getAll()),
      runLegacyStoreRequest(PROJECT_STORE, (store) => store.getAll()),
    ]);
    const projects = new Map(projectRecords.map((project) => [project.id, project]));
    return audioRecords
      .filter((record) => record?.blob instanceof Blob)
      .map((record) => ({ record, project: projects.get(record.id) || null }));
  } catch {
    return [];
  }
}

async function refreshLegacyMigration() {
  const records = await readLegacyData();
  legacyMigrateButton.hidden = !records.length;
  if (records.length) {
    legacyMigrateButton.textContent = `迁移这个浏览器里的 ${records.length} 段旧音频`;
  }
}

function deleteLegacyDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("旧数据库仍被其他页面占用，请关闭其他标签页后重试"));
  });
}

async function migrateLegacyData() {
  const legacy = await readLegacyData();
  if (!legacy.length) {
    legacyMigrateButton.hidden = true;
    return;
  }
  const approved = window.confirm(
    `将把这个浏览器里的 ${legacy.length} 段旧音频和片段上传到私人服务器。全部成功后会删除浏览器旧副本，是否继续？`,
  );
  if (!approved) return;
  legacyMigrateButton.disabled = true;
  let migrated = 0;
  try {
    for (const { record, project } of legacy) {
      legacyMigrateButton.textContent = `正在迁移 ${migrated + 1} / ${legacy.length}…`;
      const data = new FormData();
      data.append("audio", record.blob, record.name || "旧音频.mp3");
      const created = await api("/api/projects", { method: "POST", body: data });
      const legacySegments =
        readLegacySegments(record.id) ?? project?.segments ?? record.segments ?? [];
      const legacyDuration = Math.max(0, Number(project?.duration) || 0);
      await api(`/api/projects/${encodeURIComponent(created.project.id)}/state`, {
        method: "PUT",
        json: {
          revision: Number(created.project.revision) || 0,
          duration: legacyDuration,
          segments: normalizeSegments(legacySegments),
        },
      });
      migrated += 1;
    }
    await deleteLegacyDatabase();
    Object.keys(localStorage)
      .filter((key) => key.startsWith("tingjian:"))
      .forEach((key) => localStorage.removeItem(key));
    legacyMigrateButton.hidden = true;
    await refreshLibrary();
    setStatus(`旧数据迁移完成：${migrated} 段音频已保存到服务器，本地旧副本已清理`);
  } catch (error) {
    setStatus(
      `迁移在第 ${migrated + 1} 段停止：${
        error instanceof Error ? error.message : "请检查网络后重试"
      }。浏览器旧数据没有清理`,
    );
    await refreshLegacyMigration();
  } finally {
    legacyMigrateButton.disabled = false;
  }
}

function changeWaveZoom(delta) {
  if (!duration) return;
  const centerTime =
    (waveScroll.scrollLeft + waveScroll.clientWidth / 2) / pixelsPerSecond;
  pixelsPerSecond = Math.min(
    MAX_PIXELS_PER_SECOND,
    Math.max(MIN_PIXELS_PER_SECOND, pixelsPerSecond + delta),
  );
  updateWaveGeometry();
  waveScroll.scrollLeft = Math.max(
    0,
    centerTime * pixelsPerSecond - waveScroll.clientWidth / 2,
  );
  requestWaveDraw();
}

uploadButton.addEventListener("click", () => fileInput.click());
emptyUpload.addEventListener("click", () => fileInput.click());
$("#library-upload").addEventListener("click", () => fileInput.click());
legacyMigrateButton.addEventListener("click", migrateLegacyData);
transcribeButton.addEventListener("click", transcribe);
markButton.addEventListener("click", mark);
fileInput.addEventListener("change", importSelectedAudio);
favoritesFilter.addEventListener("click", () => {
  favoritesOnly = !favoritesOnly;
  renderSegments();
});

libraryToggle.addEventListener("click", openLibrary);
$("#library-close").addEventListener("click", () => closeLibrary());
libraryScrim.addEventListener("click", () => closeLibrary());

playButton.addEventListener("click", () => {
  if (!projectId) {
    fileInput.click();
  } else if (audio.paused) {
    activeSegmentId = null;
    followPlayhead = true;
    void audio.play();
  } else {
    audio.pause();
  }
});
backButton.addEventListener("click", () => {
  audio.currentTime = Math.max(0, audio.currentTime - 5);
  ensureTimeVisible(audio.currentTime);
});
forwardButton.addEventListener("click", () => {
  audio.currentTime = Math.min(duration, audio.currentTime + 5);
  ensureTimeVisible(audio.currentTime);
});
rateSelect.addEventListener("change", () => {
  audio.playbackRate = Number(rateSelect.value);
});
loopButton.addEventListener("click", () => {
  loopEnabled = !loopEnabled;
  loopButton.classList.toggle("active", loopEnabled);
  loopButton.setAttribute("aria-pressed", String(loopEnabled));
});
$("#zoom-out").addEventListener("click", () => changeWaveZoom(-8));
$("#zoom-in").addEventListener("click", () => changeWaveZoom(8));

audio.addEventListener("loadedmetadata", () => {
  const previousDuration = duration;
  duration = audio.duration || 0;
  $("#duration").textContent = formatTime(duration, true);
  updateWaveGeometry();
  renderSegments();
  if (Math.abs(duration - previousDuration) > 0.05) persistSegments();
});
audio.addEventListener("play", () => {
  playButton.textContent = "Ⅱ";
  playButton.setAttribute("aria-label", "暂停");
  renderSegments();
});
audio.addEventListener("pause", () => {
  playButton.textContent = "▶";
  playButton.setAttribute("aria-label", "播放");
  renderSegments();
});
audio.addEventListener("ended", () => {
  activeSegmentId = null;
  renderSegments();
});
audio.addEventListener("timeupdate", () => {
  $("#current-time").textContent = formatTime(audio.currentTime, true);
  const active = segments.find((segment) => segment.id === activeSegmentId);
  if (active && audio.currentTime >= active.end - 0.035) {
    if (loopEnabled) {
      audio.currentTime = active.start;
    } else {
      audio.pause();
      audio.currentTime = active.end;
    }
  }
  if (followPlayhead && !audio.paused) ensureTimeVisible(audio.currentTime);
  requestWaveDraw();
});

canvas.addEventListener("pointerdown", (event) => {
  if (!duration) return;
  wavePointer = {
    id: event.pointerId,
    startX: event.clientX,
    scrollLeft: waveScroll.scrollLeft,
    moved: false,
  };
  canvas.setPointerCapture(event.pointerId);
  canvas.classList.add("dragging");
});
canvas.addEventListener("pointermove", (event) => {
  if (!wavePointer || wavePointer.id !== event.pointerId) return;
  const delta = event.clientX - wavePointer.startX;
  if (Math.abs(delta) > 4) wavePointer.moved = true;
  if (wavePointer.moved) {
    followPlayhead = false;
    waveScroll.scrollLeft = wavePointer.scrollLeft - delta;
  }
});
function finishWavePointer(event) {
  if (!wavePointer || wavePointer.id !== event.pointerId) return;
  const moved = wavePointer.moved;
  wavePointer = null;
  canvas.classList.remove("dragging");
  if (!moved) {
    const rect = canvas.getBoundingClientRect();
    const timelineX = waveScroll.scrollLeft + event.clientX - rect.left;
    audio.currentTime = Math.min(duration, Math.max(0, timelineX / pixelsPerSecond));
    activeSegmentId = null;
    followPlayhead = true;
    renderSegments();
    requestWaveDraw();
  }
}
canvas.addEventListener("pointerup", finishWavePointer);
canvas.addEventListener("pointercancel", (event) => {
  if (wavePointer?.id === event.pointerId) {
    wavePointer = null;
    canvas.classList.remove("dragging");
  }
});
canvas.addEventListener("keydown", (event) => {
  if (!duration || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
  event.preventDefault();
  audio.currentTime = Math.min(
    duration,
    Math.max(0, audio.currentTime + (event.key === "ArrowLeft" ? -2 : 2)),
  );
  ensureTimeVisible(audio.currentTime);
  requestWaveDraw();
});
waveScroll.addEventListener("scroll", requestWaveDraw, { passive: true });

window.addEventListener("resize", updateWaveGeometry);
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && library.classList.contains("open")) {
    closeLibrary();
    return;
  }
  if (["INPUT", "TEXTAREA", "SELECT"].includes(event.target?.tagName)) return;
  if (event.code === "Space") {
    event.preventDefault();
    playButton.click();
  }
  if (event.key.toLowerCase() === "m") {
    event.preventDefault();
    mark();
  }
});

async function initializeAuthorized() {
  if (initialized) return;
  initialized = true;
  hideLogin();
  renderSegments();
  updateWaveGeometry();
  try {
    const payload = await api("/api/projects");
    const projects = Array.isArray(payload.projects) ? payload.projects : [];
    await refreshLibrary();
    void refreshLegacyMigration();
    if (projects.length) {
      const detail = await api(`/api/projects/${encodeURIComponent(projects[0].id)}`);
      await setCurrentProject(detail.project);
      setStatus("已从私人服务器打开最近练习的音频");
    } else {
      setStatus("服务器资料库还是空的，导入一段英语音频开始练习");
    }
  } catch (error) {
    initialized = false;
    if (!(error instanceof ApiError && error.status === 401)) {
      setStatus(error instanceof Error ? error.message : "没有成功读取服务器资料库");
    }
  }
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginButton.disabled = true;
  loginStatus.textContent = "正在登录…";
  try {
    await api("/api/login", {
      method: "POST",
      json: { password: loginPassword.value },
    });
    initialized = false;
    await initializeAuthorized();
  } catch (error) {
    loginStatus.textContent = error instanceof Error ? error.message : "登录失败";
    loginPassword.select();
  } finally {
    loginButton.disabled = false;
  }
});

$("#logout-button").addEventListener("click", async () => {
  await flushProjectSave();
  if (pendingSave) {
    setStatus("当前内容还没有保存，暂时不能退出登录");
    return;
  }
  try {
    await api("/api/logout", { method: "POST" });
    initialized = false;
    resetCurrentProject();
    showLogin("已退出登录");
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "退出登录失败，请检查网络");
  }
});

(async function initialize() {
  renderSegments();
  updateWaveGeometry();
  $("#connection-warning").hidden =
    window.location.protocol === "https:" ||
    ["localhost", "127.0.0.1", "::1"].includes(window.location.hostname);
  try {
    const session = await api("/api/session");
    $("#login-setup").hidden = Boolean(session.configured);
    loginPassword.disabled = !session.configured;
    loginButton.disabled = !session.configured;
    if (session.authenticated) {
      await initializeAuthorized();
    } else {
      showLogin(session.configured ? "" : "服务器尚未配置访问密码");
    }
  } catch (error) {
    showLogin(error instanceof Error ? error.message : "无法连接服务器");
  }
})();
