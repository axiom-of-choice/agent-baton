export function noteFromStopFailure(payload, env, nowIso) {
  return {
    sessionId: payload.session_id,
    cwd: payload.cwd,
    transcriptPath: payload.transcript_path,
    error: payload.error,
    lastMessage: payload.last_assistant_message,
    configDir: env.CLAUDE_CONFIG_DIR ?? null,
    identity: env.AGENT_SHIM_IDENTITY ?? null,
    at: nowIso,
  };
}

export function pickNote(notes, cwd, nowMs, maxAgeMs = 24 * 3600 * 1000) {
  let best = null;
  let bestMs = -Infinity;
  for (const note of notes) {
    if (note.cwd !== cwd || note.consumed === true) continue;
    const ms = Date.parse(note.at);
    if (Number.isNaN(ms) || nowMs - ms > maxAgeMs) continue;
    if (ms > bestMs) {
      best = note;
      bestMs = ms;
    }
  }
  return best;
}

export function renderNote(note) {
  const who = note.identity ?? note.configDir ?? "unknown account";
  return (
    `baton handoff: the previous session in this folder stopped at ${note.at} (${note.error}) on ${who}.\n` +
    `Its transcript is ${note.transcriptPath}. Last message: ${note.lastMessage}\n` +
    "Read that transcript if you need the earlier context before continuing."
  );
}

export function stateDir(env, home) {
  return env.BATON_STATE_DIR ?? `${home}/.local/state/baton`;
}
