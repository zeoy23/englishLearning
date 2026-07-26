(function exposeTingjianCore(root) {
  "use strict";

  function getSegmentPlaybackAction(activeSegmentId, targetSegmentId, isPaused) {
    if (activeSegmentId === targetSegmentId && !isPaused) return "pause";
    if (activeSegmentId === targetSegmentId && isPaused) return "resume";
    return "start";
  }

  function shouldActivateSegmentCard(key, isCardTarget) {
    return isCardTarget && (key === "Enter" || key === " ");
  }

  function getVisibleWaveRange({
    duration,
    pixelsPerSecond,
    scrollLeft,
    viewportWidth,
  }) {
    if (!(duration > 0) || !(pixelsPerSecond > 0) || !(viewportWidth > 0)) {
      return { start: 0, end: 0 };
    }
    const start = Math.max(0, Math.min(duration, scrollLeft / pixelsPerSecond));
    const end = Math.max(
      start,
      Math.min(duration, (scrollLeft + viewportWidth) / pixelsPerSecond),
    );
    return { start, end };
  }

  function normalizeSegments(value) {
    if (!Array.isArray(value)) return [];
    return value
      .filter(
        (segment) =>
          segment &&
          Number.isFinite(Number(segment.start)) &&
          Number.isFinite(Number(segment.end)) &&
          Number(segment.end) > Number(segment.start),
      )
      .map((segment) => ({
        ...segment,
        id: String(segment.id || globalThis.crypto?.randomUUID?.() || Date.now()),
        start: Number(segment.start),
        end: Number(segment.end),
        text: String(segment.text || ""),
        favorite: Boolean(segment.favorite),
      }));
  }

  const api = {
    getSegmentPlaybackAction,
    getVisibleWaveRange,
    normalizeSegments,
    shouldActivateSegmentCard,
  };

  root.TingjianCore = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window === "undefined" ? globalThis : window);
