import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startSpinner, withSpinner } from "../src/spinner.js";

const fakeStream = (isTTY = true) => {
  const write = vi.fn();
  return { stream: { isTTY, write } as unknown as NodeJS.WriteStream, write };
};
const written = (write: ReturnType<typeof vi.fn>): string[] => write.mock.calls.map((c) => String(c[0]));

describe("spinner", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("draws a new frame each time the timer fires", () => {
    const { stream, write } = fakeStream();
    const s = startSpinner("loading", { stream });
    expect(written(write)).toEqual(["\x1b[?25l", "\r\x1b[2K⠋ loading"]);
    vi.advanceTimersByTime(160);
    expect(written(write).slice(2)).toEqual(["\r\x1b[2K⠙ loading", "\r\x1b[2K⠹ loading"]);
    s.stop();
  });

  it("redraws on update only after the interval has passed", () => {
    const { stream, write } = fakeStream();
    let t = 1000;
    const s = startSpinner("a", { stream, now: () => t });
    write.mockClear();
    t += 10;
    s.update("b");
    expect(write).not.toHaveBeenCalled();
    t += 90;
    s.update("c");
    expect(written(write)).toEqual(["\r\x1b[2K⠙ c"]);
    s.stop();
  });

  it("uses the latest text for the next timer frame even when update was throttled", () => {
    const { stream, write } = fakeStream();
    const s = startSpinner("a", { stream, now: () => 0 });
    s.update("b");
    write.mockClear();
    vi.advanceTimersByTime(80);
    expect(written(write)).toEqual(["\r\x1b[2K⠙ b"]);
    s.stop();
  });

  it("clears the line and shows the cursor once even when stopped twice", () => {
    const { stream, write } = fakeStream();
    const s = startSpinner("x", { stream });
    write.mockClear();
    s.stop();
    s.stop();
    expect(written(write)).toEqual(["\r\x1b[2K\x1b[?25h"]);
    vi.advanceTimersByTime(500);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("writes nothing when disabled", () => {
    const { stream, write } = fakeStream();
    const s = startSpinner("x", { stream, enabled: false });
    s.update("y");
    vi.advanceTimersByTime(500);
    s.stop();
    expect(write).not.toHaveBeenCalled();
  });

  it("is disabled by default when the stream is not a TTY", () => {
    const { stream, write } = fakeStream(false);
    startSpinner("x", { stream }).stop();
    expect(write).not.toHaveBeenCalled();
  });

  it("withSpinner stops the spinner and rethrows when fn throws", async () => {
    const { stream, write } = fakeStream();
    await expect(
      withSpinner(
        "x",
        () => {
          throw new Error("boom");
        },
        { stream },
      ),
    ).rejects.toThrow("boom");
    expect(written(write).at(-1)).toBe("\r\x1b[2K\x1b[?25h");
  });

  it("withSpinner returns the value of fn and stops", async () => {
    const { stream, write } = fakeStream();
    await expect(withSpinner("x", async () => 7, { stream })).resolves.toBe(7);
    expect(written(write).at(-1)).toBe("\r\x1b[2K\x1b[?25h");
  });

  it("print clears the spinner line, writes the line to out and redraws", () => {
    const { stream, write } = fakeStream();
    const out = fakeStream();
    const s = startSpinner("work", { stream, out: out.stream });
    write.mockClear();
    s.print("[upload] a");
    expect(written(write)).toEqual(["\r\x1b[2K", "\r\x1b[2K⠋ work"]);
    expect(written(out.write)).toEqual(["[upload] a\n"]);
    s.stop();
  });

  it("print after stop writes the line without redrawing", () => {
    const { stream, write } = fakeStream();
    const out = fakeStream();
    const s = startSpinner("work", { stream, out: out.stream });
    s.stop();
    write.mockClear();
    s.print("late");
    expect(written(write)).toEqual(["\r\x1b[2K"]);
    expect(written(out.write)).toEqual(["late\n"]);
  });

  it("a disabled spinner prints only the line, with no terminal codes", () => {
    const { stream, write } = fakeStream(false);
    const out = fakeStream(false);
    const s = startSpinner("work", { stream, out: out.stream });
    s.print("[download] b");
    s.stop();
    expect(write).not.toHaveBeenCalled();
    expect(written(out.write)).toEqual(["[download] b\n"]);
  });
});
