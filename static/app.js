"use strict";

const $ = (selector) => document.querySelector(selector);
const {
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

const DB_NAME = "tingjian-english";
const DB_VERSION = 2;
const AUDIO_STORE = "audio";
const PROJECT_STORE = "projects";
const LAST_PROJECT = "tingjian:last-project";
const WAVE_ZOOM = "tingjian:wave-zoom";
const MIN_PIXELS_PER_SECOND = 12;
const MAX_PIXELS_PER_SECOND = 72;

let audioUrl = "";
let audioBlob = null;
let fileName = "";
let projectId = "";
let duration = 0;
let peaks = [];
let segments = [];
let markStart = null;
let activeSegmentId = null;
let loopEnabled = true;
let favoritesOnly = false;
let revealed = new Set();
let pixelsPerSecond = Math.min(
  MAX_PIXELS_PER_SECOND,
  Math.max(MIN_PIXELS_PER_SECOND, Number(localStorage.getItem(WAVE_ZOOM)) || 32),
);
let loadVersion = 0;
let persistTimer = 0;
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

function segmentKey(id) {
  return `tingjian:segments:${id}`;
}

function openDatabase() {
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

async function runStoreRequest(storeName, mode, operation) {
  const database = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      const request = operation(transaction.objectStore(storeName));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

function storeAudio(record) {
  return runStoreRequest(AUDIO_STORE, "readwrite", (store) => store.put(record));
}

function restoreAudio(id) {
  return runStoreRequest(AUDIO_STORE, "readonly", (store) => store.get(id));
}

function listAudio() {
  return runStoreRequest(AUDIO_STORE, "readonly", (store) => store.getAll());
}

function restoreProject(id) {
  return runStoreRequest(PROJECT_STORE, "readonly", (store) => store.get(id));
}

function storeProject(record) {
  return runStoreRequest(PROJECT_STORE, "readwrite", (store) => store.put(record));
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
  const id = projectId;
  const snapshot = normalizeSegments(segments);
  localStorage.setItem(segmentKey(id), JSON.stringify(snapshot));
  window.clearTimeout(persistTimer);
  const save = () => {
    storeProject({
      id,
      segments: snapshot,
      duration,
      updatedAt: Date.now(),
      lastOpenedAt: Date.now(),
    }).catch(() => setStatus("片段已保留在本地备用存储，资料库同步暂时失败"));
  };
  if (immediate) save();
  else persistTimer = window.setTimeout(save, 180);
}

async function loadProjectSegments(id, audioRecord) {
  const storedProject = await restoreProject(id);
  const legacySegments = readLegacySegments(id);
  const source = legacySegments ?? storedProject?.segments ?? audioRecord?.segments ?? [];
  const migrated = normalizeSegments(source);
  if (!storedProject || legacySegments !== null || audioRecord?.segments) {
    await storeProject({
      id,
      segments: migrated,
      duration: Number(storedProject?.duration) || 0,
      updatedAt: Date.now(),
      lastOpenedAt: Date.now(),
    });
  }
  return migrated;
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

async function setCurrentAudio(blob, name, id, { save = true, record = null } = {}) {
  const version = ++loadVersion;
  audio.pause();
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  audioUrl = URL.createObjectURL(blob);
  audioBlob = blob;
  fileName = name;
  projectId = id;
  duration = 0;
  peaks = [];
  markStart = null;
  activeSegmentId = null;
  revealed = new Set();
  favoritesOnly = false;
  waveScroll.scrollLeft = 0;
  followPlayhead = true;

  const existingRecord = record || (await restoreAudio(id));
  if (save) {
    await storeAudio({
      id,
      name,
      type: blob.type || existingRecord?.type || "audio/mpeg",
      size: blob.size,
      blob,
      importedAt: existingRecord?.importedAt || Date.now(),
    });
  }
  segments = await loadProjectSegments(id, existingRecord);
  audio.src = audioUrl;
  $("#file-name").textContent = name;
  uploadButton.textContent = "＋ 导入音频";
  emptyUpload.hidden = true;
  transcribeButton.disabled = false;
  backButton.disabled = false;
  forwardButton.disabled = false;
  localStorage.setItem(LAST_PROJECT, id);
  updateMarkButton();
  renderSegments();
  updateWaveGeometry();
  persistSegments({ immediate: true });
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
  if (!audioBlob) {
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
    id: crypto.randomUUID(),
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
  if (!audioBlob || transcribeButton.disabled) return;
  transcribeButton.disabled = true;
  transcribeButton.textContent = "正在转写…";
  setStatus("正在转写整段音频，已有分段不会被改变…");
  try {
    const data = new FormData();
    data.append("audio", audioBlob, fileName || "audio.mp3");
    const response = await fetch("/api/transcribe", { method: "POST", body: data });
    const payload = await response.json();
    if (!response.ok || !Array.isArray(payload.segments)) {
      throw new Error(payload.detail || "转写失败");
    }
    if (!segments.length) {
      segments = payload.segments.map((item) => ({
        id: crypto.randomUUID(),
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
    const records = await listAudio();
    const enriched = await Promise.all(
      records.map(async (record) => ({
        record,
        project: await restoreProject(record.id),
      })),
    );
    enriched.sort(
      (a, b) =>
        Number(b.project?.lastOpenedAt || b.record.importedAt || 0) -
        Number(a.project?.lastOpenedAt || a.record.importedAt || 0),
    );
    list.replaceChildren();
    if (!enriched.length) {
      const empty = document.createElement("div");
      empty.className = "library-empty";
      empty.innerHTML = "<strong>还没有音频</strong><span>导入后会自动出现在这里。</span>";
      list.append(empty);
    }
    enriched.forEach(({ record, project }) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = `library-item${record.id === projectId ? " active" : ""}`;
      const icon = document.createElement("span");
      icon.className = "library-item-icon";
      icon.textContent = record.id === projectId ? "▶" : "♫";
      const copy = document.createElement("span");
      copy.className = "library-item-copy";
      const name = document.createElement("strong");
      name.textContent = record.name || "未命名音频";
      const favoriteCount = normalizeSegments(project?.segments).filter(
        (segment) => segment.favorite,
      ).length;
      const meta = document.createElement("small");
      meta.textContent = [
        formatBytes(Number(record.size || record.blob?.size)),
        `${normalizeSegments(project?.segments).length} 个片段`,
        favoriteCount ? `${favoriteCount} 个收藏` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      copy.append(name, meta);
      item.append(icon, copy);
      item.addEventListener("click", async () => {
        if (record.id === projectId) {
          closeLibrary();
          return;
        }
        closeLibrary({ restoreFocus: false });
        setStatus(`正在打开 ${record.name}…`);
        try {
          await setCurrentAudio(record.blob, record.name, record.id, {
            save: false,
            record,
          });
          setStatus("已切换音频，上次的片段和收藏也已恢复");
        } catch {
          setStatus("没有成功打开这段音频，请重新导入");
        }
      });
      list.append(item);
    });
    if (navigator.storage?.estimate) {
      const estimate = await navigator.storage.estimate();
      $("#library-storage").textContent =
        estimate.usage && estimate.quota
          ? `本地已用 ${formatBytes(estimate.usage)} / 可用约 ${formatBytes(estimate.quota)}`
          : "音频仅保存在当前浏览器";
    } else {
      $("#library-storage").textContent = "音频仅保存在当前浏览器";
    }
  } catch {
    list.innerHTML = '<div class="library-empty"><strong>资料库暂时无法读取</strong></div>';
  }
}

async function importSelectedAudio() {
  const file = fileInput.files?.[0];
  if (!file) return;
  if (!file.type.startsWith("audio/") && !file.name.toLowerCase().endsWith(".mp3")) {
    setStatus("请选择 MP3、M4A、WAV 等音频文件");
    return;
  }
  const id = `${file.name}:${file.size}:${file.lastModified}`;
  setStatus("正在保存音频并读取波形…");
  try {
    await setCurrentAudio(file, file.name, id);
    closeLibrary({ restoreFocus: false });
    setStatus("音频已保存到资料库。先听，不要急着看文字");
  } catch {
    setStatus("没有成功保存这段音频，请检查浏览器存储空间后重试");
  } finally {
    fileInput.value = "";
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
  localStorage.setItem(WAVE_ZOOM, String(pixelsPerSecond));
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
  if (!audioBlob) {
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
  duration = audio.duration || 0;
  $("#duration").textContent = formatTime(duration, true);
  updateWaveGeometry();
  renderSegments();
  persistSegments();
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

(async function initialize() {
  renderSegments();
  updateWaveGeometry();
  void refreshLibrary();
  const last = localStorage.getItem(LAST_PROJECT);
  if (!last) return;
  try {
    const record = await restoreAudio(last);
    if (record) {
      await setCurrentAudio(record.blob, record.name, record.id, {
        save: false,
        record,
      });
      setStatus("已恢复上次的练习，文字仍然保持隐藏");
    }
  } catch {
    setStatus("没有恢复上次的音频，请从左上角资料库重新选择");
  }
})();
