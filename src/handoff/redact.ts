// Fixed pattern list, no entropy heuristic: it does not promise to find every secret.
const REDACTED = "[redacted]";

const WHOLE_MATCH_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /sk-(?:proj-)?[A-Za-z0-9_-]{32,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /gh[pousr]_[A-Za-z0-9]{36,}/g,
  /github_pat_[A-Za-z0-9_]{50,}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
];

const URL_CREDENTIALS = /:\/\/[^\s/:@]+:[^\s/@]+@/g;

// NAME is KEY, SECRET, TOKEN or PASSWORD, or ends in _KEY, _SECRET, _TOKEN or _PASSWORD
// (which covers _ACCESS_KEY). Group 1 is the name and separator, group 2 the value.
const ASSIGNMENT =
  /^([ \t]*(?:export[ \t]+)?(?:[A-Z][A-Z0-9_]*_)?(?:KEY|SECRET|TOKEN|PASSWORD)[ \t]*[=:][ \t]*)(\S.*?)[ \t]*$/gm;

export function redactSecrets(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;

  for (const pattern of WHOLE_MATCH_PATTERNS) {
    out = out.replace(pattern, () => {
      count += 1;
      return REDACTED;
    });
  }

  out = out.replace(URL_CREDENTIALS, () => {
    count += 1;
    return `://${REDACTED}@`;
  });

  out = out.replace(ASSIGNMENT, (match, head: string, value: string) => {
    if (value === REDACTED) return match;
    count += 1;
    return `${head}${REDACTED}`;
  });

  return { text: out, count };
}
