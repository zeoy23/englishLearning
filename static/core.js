(function exposeTingjianCore(root) {
  "use strict";

  let fallbackSequence = 0;

  function createId(cryptoProvider = globalThis.crypto) {
    if (typeof cryptoProvider?.randomUUID === "function") {
      return cryptoProvider.randomUUID();
    }
    if (typeof cryptoProvider?.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      cryptoProvider.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
      return [
        hex.slice(0, 4).join(""),
        hex.slice(4, 6).join(""),
        hex.slice(6, 8).join(""),
        hex.slice(8, 10).join(""),
        hex.slice(10, 16).join(""),
      ].join("-");
    }
    fallbackSequence += 1;
    return `local-${Date.now().toString(36)}-${fallbackSequence.toString(36)}`;
  }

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
        id: String(segment.id || createId()),
        start: Number(segment.start),
        end: Number(segment.end),
        text: String(segment.text || ""),
        favorite: Boolean(segment.favorite),
      }));
  }

  const api = {
    createId,
    getSegmentPlaybackAction,
    getVisibleWaveRange,
    normalizeSegments,
    shouldActivateSegmentCard,
  };

  root.TingjianCore = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window === "undefined" ? globalThis : window);
