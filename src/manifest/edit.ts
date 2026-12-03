import fs from "node:fs";
import YAML from "yaml";

// Writes in place with writeFileSync: the config is usually a symlink into another folder, and a rename would replace the link.
// Returns false, without writing, when `edit` reports no change.
export function editYaml(file: string, edit: (doc: YAML.Document) => boolean): boolean {
  const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
  const firstError = doc.errors[0];
  if (firstError) throw new Error(firstError.message);
  if (!edit(doc)) return false;
  fs.writeFileSync(file, doc.toString());
  return true;
}
