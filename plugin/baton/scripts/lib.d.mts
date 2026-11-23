export type HandoffNote = {
  sessionId: string;
  cwd: string;
  transcriptPath: string;
  error: string;
  lastMessage: string;
  configDir: string | null;
  identity: string | null;
  at: string;
  consumed?: boolean;
};

export function noteFromStopFailure(
  payload: Record<string, unknown>,
  env: Record<string, string | undefined>,
  nowIso: string,
): HandoffNote;
export function pickNote(notes: HandoffNote[], cwd: string, nowMs: number, maxAgeMs?: number): HandoffNote | null;
export function renderNote(note: HandoffNote): string;
export function stateDir(env: Record<string, string | undefined>, home: string): string;
