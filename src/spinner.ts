export type Spinner = { update(text: string): void; stop(): void };
export type SpinnerOptions = { stream?: NodeJS.WriteStream; enabled?: boolean; intervalMs?: number; now?: () => number };

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const CLEAR_LINE = "\r\x1b[2K";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";

const NOOP: Spinner = { update: () => {}, stop: () => {} };

/**
 * Draws on a timer for async waits, and from `update()` for synchronous loops where the timer
 * cannot fire. Writes nothing unless the stream is a TTY (or `enabled` says otherwise).
 */
export function startSpinner(text: string, o: SpinnerOptions = {}): Spinner {
  const stream = o.stream ?? process.stderr;
  if (!(o.enabled ?? Boolean(stream.isTTY))) return NOOP;
  const intervalMs = o.intervalMs ?? 80;
  const now = o.now ?? Date.now;
  let label = text;
  let frame = 0;
  let lastDraw = now();
  let stopped = false;
  const draw = (): void => {
    stream.write(`${CLEAR_LINE}${FRAMES[frame % FRAMES.length]} ${label}`);
    lastDraw = now();
  };
  stream.write(HIDE_CURSOR);
  draw();
  const timer = setInterval(() => {
    frame++;
    draw();
  }, intervalMs);
  timer.unref();
  return {
    update(next) {
      label = next;
      if (stopped || now() - lastDraw < intervalMs) return;
      frame++;
      draw();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      stream.write(`${CLEAR_LINE}${SHOW_CURSOR}`);
    },
  };
}

export async function withSpinner<T>(text: string, fn: (s: Spinner) => Promise<T> | T, o?: SpinnerOptions): Promise<T> {
  const s = startSpinner(text, o);
  try {
    return await fn(s);
  } finally {
    s.stop();
  }
}
