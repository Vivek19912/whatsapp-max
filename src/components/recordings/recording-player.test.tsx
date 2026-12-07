import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { clampSeek, RecordingPlayer, SEEK_STEP_SECONDS } from "./recording-player";

// ---------------------------------------------------------------------------
// RecordingPlayer — the single full audio player shared by every
// playback surface (table popover). SSR covers the complete
// control set against the real secure audio endpoint; behavior
// (play/pause, seek, speed, volume) stays owned by the element.
// ---------------------------------------------------------------------------

function html(recordingId = "r-1", autoplay = false) {
  return renderToStaticMarkup(
    <RecordingPlayer recordingId={recordingId} autoplay={autoplay} />,
  );
}

describe("RecordingPlayer controls", () => {
  it("streams the existing secure audio endpoint for the recording", () => {
    const out = html("rec-9");
    expect(out).toContain("<audio");
    expect(out).toContain('src="/api/recordings/rec-9/audio"');
    expect(out).toContain('preload="none"');
  });

  it("keeps Play/Pause, seek bar, and time readout", () => {
    const out = html();
    expect(out).toContain('aria-label="Play"');
    expect(out).toContain('aria-label="Seek"');
    expect(out).toContain("0:00 / 0:00");
  });

  it("keeps all four playback speeds", () => {
    const out = html();
    expect(out).toContain('aria-label="Playback speed"');
    for (const label of ["1x", "1.25x", "1.5x", "2x"]) {
      expect(out).toContain(`>${label}<`);
    }
  });

  it("keeps volume mute toggle and slider", () => {
    const out = html();
    expect(out).toContain('aria-label="Mute"');
    expect(out).toContain('aria-label="Volume"');
  });

  it("autoplays only when requested", () => {
    // React renders the DOM property camelCased (autoPlay="") and
    // omits it when false: autoplay must appear exactly when asked.
    expect(html("r-1", true)).toContain("autoPlay");
    expect(html("r-1", false)).not.toContain("autoPlay");
  });

  it("keeps every control inside the container with flexible sizing", () => {
    const out = html();
    // Sliders flex instead of forcing fixed widths: the seek bar
    // and (previously overflowing) volume slider shrink with the
    // container, and the second row wraps instead of clipping.
    expect(out).toContain("min-w-0 flex-1");
    expect(out).toContain("flex-wrap");
    expect(out).not.toContain("w-24");
  });
});

describe("RecordingPlayer 10-second skip controls", () => {
  it("renders rewind and forward buttons flanking Play/Pause", () => {
    const out = html();
    const backIdx = out.indexOf('aria-label="Back 10 seconds"');
    const playIdx = out.indexOf('aria-label="Play"');
    const fwdIdx = out.indexOf('aria-label="Forward 10 seconds"');
    expect(backIdx).toBeGreaterThan(-1);
    expect(fwdIdx).toBeGreaterThan(-1);
    // Order: rewind | play | forward — the skip buttons never
    // detach from the transport they control.
    expect(backIdx).toBeLessThan(playIdx);
    expect(playIdx).toBeLessThan(fwdIdx);
  });

  it("labels tooltips and 10 Badges on circular arrows", () => {
    const out = html();
    expect(out).toContain('title="Back 10 seconds"');
    expect(out).toContain('title="Forward 10 seconds"');
    const badges = out.match(/>10</g) ?? [];
    expect(badges.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps every pre-existing control untouched", () => {
    const out = html();
    // Play/Pause, seek bar + readout, speeds, mute + volume, and
    // the secure endpoint all survive the skip-button addition.
    expect(out).toContain('aria-label="Play"');
    expect(out).toContain('aria-label="Seek"');
    expect(out).toContain("0:00 / 0:00");
    expect(out).toContain('aria-label="Playback speed"');
    expect(out).toContain('aria-label="Mute"');
    expect(out).toContain('aria-label="Volume"');
    expect(out).toContain('src="/api/recordings/r-1/audio"');
  });
});

describe("clampSeek", () => {
  it("uses a fixed 10-second step", () => {
    expect(SEEK_STEP_SECONDS).toBe(10);
  });

  it("moves within the playable range", () => {
    // 4:29 / 5:04 sample from the player screenshot.
    expect(clampSeek(269, -10, 304)).toBe(259);
    expect(clampSeek(269, 10, 304)).toBe(279);
  });

  it("never seeks before 0:00", () => {
    expect(clampSeek(5, -10, 304)).toBe(0);
    expect(clampSeek(0, -10, 304)).toBe(0);
    expect(clampSeek(0, 10, 304)).toBe(10);
  });

  it("never seeks past the recording duration", () => {
    expect(clampSeek(300, 10, 304)).toBe(304);
    expect(clampSeek(304, 10, 304)).toBe(304);
    expect(clampSeek(299.4, 10, 304)).toBe(304);
  });

  it("handles unknown durations and repeated seeks", () => {
    // Metadata not loaded yet: only the lower bound applies.
    expect(clampSeek(30, -10, Number.NaN)).toBe(20);
    expect(clampSeek(5, -10, Number.NaN)).toBe(0);
    // Repeated clicks re-apply from the live position — no
    // restarts, no drift beyond the clamps.
    let t = 100;
    t = clampSeek(t, -10, 120);
    t = clampSeek(t, -10, 120);
    expect(t).toBe(80);
    expect(clampSeek(115, 10, 120)).toBe(120);
    expect(clampSeek(0, -10, 0)).toBe(0);
  });
});
