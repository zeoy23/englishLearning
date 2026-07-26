"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createId,
  getSegmentPlaybackAction,
  getVisibleWaveRange,
  normalizeSegments,
  shouldActivateSegmentCard,
} = require("../static/core.js");

test("公网 HTTP 缺少 randomUUID 时使用随机字节生成片段 ID", () => {
  const id = createId({
    getRandomValues(bytes) {
      bytes.fill(0);
      return bytes;
    },
  });
  assert.equal(id, "00000000-0000-4000-8000-000000000000");
});

test("安全上下文优先使用浏览器原生 randomUUID", () => {
  assert.equal(createId({ randomUUID: () => "native-uuid" }), "native-uuid");
});

test("再次点击正在播放的同一片段会暂停", () => {
  assert.equal(getSegmentPlaybackAction("clip-1", "clip-1", false), "pause");
  assert.equal(getSegmentPlaybackAction("clip-1", "clip-1", true), "resume");
  assert.equal(getSegmentPlaybackAction("clip-1", "clip-2", false), "start");
});

test("只有卡片本身获得按键时才响应空格或回车", () => {
  assert.equal(shouldActivateSegmentCard(" ", true), true);
  assert.equal(shouldActivateSegmentCard("Enter", true), true);
  assert.equal(shouldActivateSegmentCard(" ", false), false);
});

test("波形按滚动位置计算当前可见时间窗", () => {
  assert.deepEqual(
    getVisibleWaveRange({
      duration: 600,
      pixelsPerSecond: 32,
      scrollLeft: 3200,
      viewportWidth: 640,
    }),
    { start: 100, end: 120 },
  );
});

test("旧片段数据迁移时补齐收藏字段并保留文本空格", () => {
  assert.deepEqual(
    normalizeSegments([{ id: "a", start: "1", end: "2", text: "hello world" }]),
    [{ id: "a", start: 1, end: 2, text: "hello world", favorite: false }],
  );
});
