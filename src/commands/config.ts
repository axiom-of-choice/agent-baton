import fs from "node:fs";
import YAML from "yaml";
import { z } from "zod";
import { editYaml } from "../manifest/edit.js";
import { ConfigSchema } from "../manifest/schema.js";

export type ConfigRequest = {
  action: "get" | "set" | "unset" | "path";
  configPath: string;
  key?: string;
  value?: string;
};

export type ConfigResult = { lines: string[]; exitCode: number };

const fail = (line: string): ConfigResult => ({ lines: [line], exitCode: 1 });

const INPUT_SCHEMA = z.toJSONSchema(ConfigSchema, { io: "input" });

// True when the dotted path names a key of the config schema, whether or not the file sets it.
function isSchemaKey(segments: string[]): boolean {
  let node: z.core.JSONSchema._JSONSchema = INPUT_SCHEMA;
  for (const segment of segments) {
    const next: z.core.JSONSchema._JSONSchema | undefined = typeof node === "object" ? node.properties?.[segment] : undefined;
    if (next === undefined) return false;
    node = next;
  }
  return true;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const render = (value: unknown): string[] =>
  typeof value === "object" && value !== null ? YAML.stringify(value).trimEnd().split("\n") : [String(value)];

const firstZodError = (error: z.ZodError): string => {
  const issue = error.issues[0];
  if (issue === undefined) return "invalid config";
  const where = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${where}${issue.message}`;
};

function validate(file: string): string | undefined {
  const res = ConfigSchema.safeParse(YAML.parse(fs.readFileSync(file, "utf8")));
  return res.success ? undefined : firstZodError(res.error);
}

// Edits the file, validates the result with ConfigSchema, and puts the original text back when it does not validate.
function editValidated(file: string, edit: (doc: YAML.Document) => boolean): { changed: boolean; error?: string } {
  const original = fs.readFileSync(file, "utf8");
  let changed: boolean;
  try {
    changed = editYaml(file, edit);
  } catch (err) {
    return { changed: false, error: (err as Error).message };
  }
  if (!changed) return { changed: false };
  const error = validate(file);
  if (error !== undefined) {
    fs.writeFileSync(file, original);
    return { changed: false, error };
  }
  return { changed: true };
}

function showPath(file: string): ConfigResult {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return fail(`no config at ${file}`);
  const target = fs.realpathSync(file);
  return { lines: [target === file ? file : `${file} -> ${target}`], exitCode: 0 };
}

export function runConfig(req: ConfigRequest): ConfigResult {
  if (req.action === "path") return showPath(req.configPath);

  const key = req.key ?? "";
  const segments = key.split(".");
  if (key === "" || !isSchemaKey(segments)) return fail(`unknown key ${key}`);
  if (!fs.existsSync(req.configPath)) return fail(`no config at ${req.configPath}`);

  if (req.action === "get") {
    let raw: unknown;
    try {
      raw = YAML.parse(fs.readFileSync(req.configPath, "utf8"));
    } catch (err) {
      return fail((err as Error).message);
    }
    const parsed = ConfigSchema.safeParse(raw);
    if (!parsed.success) return fail(firstZodError(parsed.error));
    let value: unknown = parsed.data;
    for (const segment of segments) {
      value = isRecord(value) ? value[segment] : undefined;
    }
    if (value === undefined) return fail(`${key} is not set`);
    return { lines: render(value), exitCode: 0 };
  }

  if (req.action === "set") {
    const text = req.value ?? "";
    let value: unknown;
    try {
      value = YAML.parse(text);
    } catch (err) {
      return fail(`could not parse value "${text}": ${(err as Error).message}`);
    }
    if (typeof value === "object" && value !== null) return fail(`value must be a scalar, got "${text}"`);
    const out = editValidated(req.configPath, (doc) => {
      doc.setIn(segments, value);
      return true;
    });
    if (out.error !== undefined) return fail(out.error);
    return { lines: [`set ${key} = ${text} in ${req.configPath}`], exitCode: 0 };
  }

  const out = editValidated(req.configPath, (doc) => doc.deleteIn(segments));
  if (out.error !== undefined) return fail(out.error);
  return { lines: [out.changed ? `unset ${key} in ${req.configPath}` : `${key} is not set in ${req.configPath}`], exitCode: 0 };
}
