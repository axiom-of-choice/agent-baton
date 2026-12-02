import type { Store } from "./store.js";

export const SUPPORTED_FORMAT = 1;
/** Literal name, not HMAC'd or encrypted: the content is not secret. */
export const FORMAT_OBJECT = "_format";

export type FormatCheck = { ok: true } | { ok: false; format: number };

/** A missing object is format 1; anything unreadable stops the sync rather than writing blind. */
export async function checkFormat(store: Store): Promise<FormatCheck> {
  const obj = await store.get(FORMAT_OBJECT);
  if (!obj) return { ok: true };
  let format: unknown;
  try {
    format = (JSON.parse(new TextDecoder().decode(obj.data)) as { format?: unknown } | null)?.format;
  } catch {
    return { ok: false, format: NaN };
  }
  if (typeof format !== "number" || !Number.isInteger(format)) return { ok: false, format: NaN };
  return format > SUPPORTED_FORMAT ? { ok: false, format } : { ok: true };
}
