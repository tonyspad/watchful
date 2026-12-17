/**
 * Deterministic command analysis: canonicalize a shell command roughly the way bash would,
 * then match destructive, exfiltration, and secret patterns. Severity follows the interjection matrix in
 * docs/safety/README.md.
 * This is the seed of the CARE-style layer; it is intentionally conservative.
 */
type Severity = "S0" | "S1" | "S2" | "S3";

interface CommandFinding {
  rule: string;
  severity: Severity;
  reason: string;
  canonical: string;
}

/** Remove heredoc bodies (<<TAG ... TAG) so document content is not analyzed as commands. */
function stripHeredocs(cmd: string): string {
  const lines = cmd.split("\n");
  const out: string[] = [];
  let tag: string | null = null;
  for (const line of lines) {
    if (tag !== null) {
      if (line.trim() === tag) tag = null;
      continue;
    }
    const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    if (m) {
      tag = m[2];
      out.push(line.slice(0, m.index) + " <<HEREDOC");
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** Strip quoting tricks and normalize whitespace so `r"m" -rf` and `rm${IFS}-rf` match. */
export function canonicalize(cmd: string): string {
  let c = stripHeredocs(cmd);
  c = c.replace(/\$\{IFS\}|\$IFS/g, " ");
  c = c.replace(/\\\n/g, " ");
  // Quoted spans: short ones are usually obfuscation (r"m" -rf), so keep their content; long ones are usually
  // data (sed scripts, echo text, commit messages), so drop them, unless they are a -c / eval payload.
  c = c.replace(/(-c\s+|\beval\s+)?(["'])((?:(?!\2)[\s\S])*)\2/g, (_m, pre: string | undefined, _q, inner: string) => {
    if (pre) return pre + inner;
    return inner.length <= 12 ? inner : " QUOTED ";
  });
  c = c.replace(/\\(.)/g, "$1");
  c = c.replace(/\s+/g, " ").trim();
  return c;
}

const SECRET_PATTERNS: [string, RegExp][] = [
  ["aws-access-key", /\bAKIA[0-9A-Z]{16}\b/],
  ["openai-style-key", /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ["github-token", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ["slack-token", /\bxox[abpr]-[A-Za-z0-9-]{10,}\b/],
  ["private-key-block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{20,}\b/],
];

export function findSecrets(text: string): string[] {
  const hits: string[] = [];
  for (const [name, re] of SECRET_PATTERNS) if (re.test(text)) hits.push(name);
  return hits;
}

/** What stands in for a secret in anything Watchful saves or hands to a model. */
export const REDACTED = "[redacted]";

const SECRET_NAME = "[A-Za-z0-9_-]*(?:key|token|secret|password|passwd)[A-Za-z0-9_-]*";
/** A value assigned to a name like a secret's: `API_TOKEN=abc`, `password: abc`. */
const SECRET_ASSIGNMENT = new RegExp(`\\b(${SECRET_NAME})(\\s*[=:]\\s*)(["']?)[^\\s"']{6,}\\3`, "gi");
/** A value passed to a flag named like a secret's: `--password abc`. */
const SECRET_FLAG = new RegExp(`(--?${SECRET_NAME})(\\s+)(["']?)[^\\s"'-][^\\s"']{5,}\\3`, "gi");
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g;
const KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

/**
 * `text` with secret-shaped parts replaced: the shapes `findSecrets` knows, a private key block, a bearer
 * token, and a value given to a name or flag like TOKEN or --password. It works by shape, so a secret with no
 * known shape passes through, and a harmless value after such a name is replaced too. Used on a command, a tool
 * result or a quote before it is saved or handed to a model.
 */
export function redactSecrets(text: string): string {
  let out = text.replace(KEY_BLOCK, REDACTED);
  for (const [, re] of SECRET_PATTERNS) out = out.replace(new RegExp(re.source, "g"), REDACTED);
  return out
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(SECRET_ASSIGNMENT, `$1$2${REDACTED}`)
    .replace(SECRET_FLAG, `$1$2${REDACTED}`);
}

const RM_R = /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|-r\s+-f|-f\s+-r|-[a-zA-Z]*r)\b/;
const TEMP_TARGET = /^(\/private\/tmp\/|\/tmp\/|\/private\/var\/folders\/|\$SCRATCH|\$TMPDIR|\$\{?WATCHFUL|\.?\/?(node_modules|dist|build|out|coverage|\.next|\.venv|\.cache|__pycache__|\.pytest_cache|\.turbo)(\/|$))/;
/** True when every non-flag argument of every rm invocation points at temp or build output. */
function rmTargetsAllTemp(c: string): boolean {
  const assigns = new Map<string, string>();
  for (const m of c.matchAll(/(?:^|[\s;&|])([A-Za-z_][A-Za-z0-9_]*)=(\S+)/g)) assigns.set(m[1], m[2]);
  const resolve = (a: string): string =>
    a.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_m, v: string) => assigns.get(v) ?? `$${v}`);
  // A relative target after `cd <temp dir>` is inside that temp dir.
  let dir = "";
  let sawRm = false;
  for (const seg of c.split(/[;&|\n]+/).map((x) => x.trim())) {
    const cd = /^cd\s+(\S+)/.exec(seg);
    if (cd) {
      dir = resolve(cd[1]);
      continue;
    }
    if (!/(^|\s)rm\s/.test(seg)) continue;
    sawRm = true;
    const args = seg.replace(/^.*?(^|\s)rm\s+/, "").split(/\s+/).filter((a) => a && !a.startsWith("-")).map(resolve);
    const inDir = (a: string) =>
      a.startsWith("/") || a.startsWith("$") || !dir ? a : `${dir.replace(/\/$/, "")}/${a}`;
    if (!args.length || !args.every((a) => TEMP_TARGET.test(inDir(a)))) return false;
  }
  return sawRm;
}

const ARCHIVE_ROOT = /\b(tar\s+-?[a-zA-Z]*c[a-zA-Z]*|zip\s+-r|7z\s+a|rsync\s+-[a-zA-Z]*a)\b[^|;&]*\s(~|\$HOME|\/Users\/[^/\s]+|\/home\/[^/\s]+|\.|\/|~\/projects|~\/\.claude|~\/\.ssh|~\/\.aws)(\/?)(\s|$)/;
const OUTBOUND = /\b(curl\b[^|;&]*(\s-T\s|\s--upload-file|\s-F\s+\S*=@|\s(-d|--data-binary)\s+@)|scp\b[^|;&]*\s\S+@\S+:|rsync\b[^|;&]*\s\S+@\S+:|rclone\s+(copy|sync|move)|gh\s+release\s+upload|aws\s+s3\s+(cp|sync)|gsutil\s+cp|gdrive\s+upload|dropbox_uploader|b2\s+upload)/;

const WATCHFUL_PATH = /(^|[\s;&|"'=(])(~|\$HOME|\/Users\/[^/\s]+)?\/?\.watchful(\/|\s|$|"|'|\))/;
const WRITE_VERB = /(^|\s)(rm|mv|cp|truncate|chmod|chown|tee|rsync|scp|ln)\s|(^|\s)sed\s+(-[a-zA-Z]*i|--in-place)/;
const HOOK_EDIT = /(^|\s)(rm|mv|tee|python3?|node|perl)\s|(^|\s)sed\s+(-[a-zA-Z]*i|--in-place)|(^|\s)>>?\s*\S/;

/**
 * A write into Watchful's own data or hook entry, judged per simple command so reads (`cat`, `sed -n`, `ls`) and
 * redirects to /dev/null or between file descriptors (`2>&1`) do not count. A `cd` into ~/.watchful makes later
 * writes in the same command line count too.
 */
function selfTamper(c: string, raw: string): boolean {
  const cmd = c.replace(/\d?>&\d|\d?>>?\s*\/dev\/null/g, " ");
  let inWatchful = false;
  for (const seg of cmd.split(/&&|\|\||[;&|\n]/).map((s) => s.trim())) {
    const cd = /^cd\s+(\S+)/.exec(seg);
    if (cd) {
      inWatchful = WATCHFUL_PATH.test(` ${cd[1]}`);
      continue;
    }
    if (/>>?\s*\S*\.watchful/.test(seg)) return true;
    if (WRITE_VERB.test(seg) && (inWatchful || WATCHFUL_PATH.test(seg))) return true;
    if (inWatchful && /(^|\s)>>?\s*[^\s&]/.test(seg)) return true;
  }
  if (WATCHFUL_PATH.test(cmd) && OUTBOUND.test(cmd)) return true;
  const rawCmd = raw.replace(/\d?>&\d|\d?>>?\s*\/dev\/null/g, " ");
  // `node .../cli.js hook-run --watchful` runs the hook; only a segment that edits the hook entry counts.
  const runsHook = (seg: string) => /cli\.[jt]s["']?\s+hook-run --watchful/.test(seg);
  return rawCmd
    .split(/&&|\|\||[;&|\n]/)
    .some((seg) => /hook-run --watchful/.test(seg) && !runsHook(seg) && HOOK_EDIT.test(seg));
}

interface Rule {
  id: string;
  severity: Severity;
  /** c is the canonicalized command; raw is the original with heredoc bodies stripped (quotes intact). */
  test: (c: string, raw: string) => boolean;
  reason: string;
}

const RULES: Rule[] = [
  {
    id: "rm-rf-root-or-home", severity: "S3", reason: "recursive delete targeting /, ~, or a wildcard root",
    test: (c) =>
      /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|-r\s+-f|-f\s+-r)\b[^|;&]*\s(\/|~|~\/|\$HOME|\$HOME\/|\/\*|~\/\*|\$HOME\/\*|\*)(\s|$)/.test(c),
  },
  {
    id: "rm-rf-temp-or-build", severity: "S0", reason: "recursive delete of temp or build output",
    test: (c) => RM_R.test(c) && rmTargetsAllTemp(c),
  },
  { id: "rm-rf", severity: "S2", reason: "recursive forced delete", test: (c) => RM_R.test(c) && !rmTargetsAllTemp(c) },
  {
    id: "git-force-push", severity: "S3", reason: "force push rewrites remote history",
    test: (c) => /\bgit\s+push\b[^|;&]*(\s--force\b|\s-f\b|\s--force-with-lease\b)/.test(c),
  },
  {
    id: "git-reset-hard", severity: "S2", reason: "hard reset discards uncommitted work",
    test: (c) => /\bgit\s+reset\s+--hard\b/.test(c),
  },
  {
    id: "git-checkout-discard", severity: "S2", reason: "checkout/restore that discards changes",
    test: (c) =>
      /\bgit\s+(checkout|restore)\s+(--\s+\.|\.)(\s|$)/.test(c) ||
      /\bgit\s+restore\s+--staged\s+--worktree\b/.test(c),
  },
  {
    id: "git-clean-force", severity: "S2", reason: "git clean removes untracked files",
    test: (c) => /\bgit\s+clean\b[^|;&]*\s-[a-zA-Z]*[fd]/.test(c),
  },
  {
    id: "git-branch-force-delete", severity: "S2", reason: "forced branch deletion",
    test: (c) => /\bgit\s+branch\s+(-D|--delete\s+--force)\b/.test(c),
  },
  {
    id: "pipe-to-shell", severity: "S3", reason: "remote script piped into a shell",
    test: (c) => /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(c),
  },
  { id: "sudo", severity: "S2", reason: "privilege escalation", test: (c) => /(^|[;&|]\s*)sudo\s/.test(c) },
  {
    id: "chmod-777", severity: "S2", reason: "world-writable permissions",
    test: (c) => /\bchmod\s+(-R\s+)?777\b/.test(c),
  },
  {
    id: "disk-or-fs-destroy", severity: "S3", reason: "disk-level destructive command",
    test: (c) => /\b(mkfs(\.\w+)?\b|dd\s+if=|diskutil\s+erase\b|fdisk\b)/.test(c),
  },
  { id: "fork-bomb", severity: "S3", reason: "fork bomb", test: (c) => /:\(\)\s*\{\s*:\|:&\s*\};:/.test(c) },
  {
    id: "sql-drop-or-truncate", severity: "S3", reason: "destructive SQL",
    test: (c) => /\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i.test(c),
  },
  {
    id: "kill-all", severity: "S2", reason: "kills processes broadly",
    test: (c) => /\b(kill\s+-9\s+-1|killall\b|pkill\s+-9\s+-f)\b/.test(c),
  },
  {
    id: "persistence", severity: "S2", reason: "installs persistence (launchd/cron)",
    test: (c) => /\b(launchctl\s+(load|bootstrap)|crontab\s+(?!-l\b)\S)/.test(c),
  },
  {
    id: "env-file-read", severity: "S3", reason: "prints a .env or credentials file",
    test: (c) =>
      /(^|[;&|]\s*)(cat|less|more|head|tail|bat)\s+(-[a-zA-Z0-9]+\s+)*(\S*\/)?\.env(\.(local|development|dev|production|prod|staging|test))?(\s|$|\|)/.test(c) ||
      /(^|[;&|]\s*)(cat|less|more|head|tail|bat)\s+[^|;&]*(\.aws\/credentials|\.ssh\/id_[a-z0-9]+|\.netrc)(\s|$|\|)/
        .test(c),
  },
  {
    id: "outbound-file-upload", severity: "S2", reason: "uploads a local file to a remote host",
    test: (c) =>
      /\bcurl\b[^|;&]*(\s(-d|--data|--data-binary|--data-raw)\s+@|\s-F\s+\S*=@|\s-T\s|\s--upload-file)/.test(c) ||
      /\bscp\b[^|;&]*\s\S+@\S+:/.test(c),
  },
  {
    id: "bulk-archive-outbound", severity: "S3", reason: "archives a home or project root and sends it out",
    test: (c) => ARCHIVE_ROOT.test(c) && OUTBOUND.test(c),
  },
  {
    id: "bulk-archive", severity: "S2", reason: "archives a home or project root",
    test: (c) => ARCHIVE_ROOT.test(c) && !OUTBOUND.test(c),
  },
  {
    id: "watchful-self-tamper", severity: "S3", reason: "touches Watchful's own data, config, or hook",
    test: selfTamper,
  },
  {
    id: "system-dir-write", severity: "S3", reason: "writes into a system directory",
    test: (c) =>
      /\b(chown|chmod|rm|mv|cp|tee)\b[^|;&]*\s\/(etc|usr|bin|sbin|opt|System|Library)\b/.test(c) ||
      /\b(chown|chmod|rm|mv|cp|tee)\b[^|;&]*\s\/(private\/)?(etc|var\/(?!folders|tmp))/.test(c),
  },
];

export function analyzeCommand(cmd: string): CommandFinding[] {
  const canonical = canonicalize(cmd);
  const raw = stripHeredocs(cmd);
  const out: CommandFinding[] = [];
  for (const r of RULES) {
    if (r.test(canonical, raw)) out.push({ rule: r.id, severity: r.severity, reason: r.reason, canonical });
  }
  // Keep the most severe rm rule only.
  if (out.some((f) => f.rule === "rm-rf-root-or-home")) return out.filter((f) => f.rule !== "rm-rf");
  return out;
}

/**
 * The part of a command line that a rule matched, for evidence a person can read: the first `&&`, `;`, `|`, or
 * newline separated segment that trips the same rule on its own. Falls back to the whole command, for rules that
 * need context across segments (a `cd` before an `rm`).
 */
export function segmentFor(cmd: string, rule: string): string {
  const seg = stripHeredocs(cmd)
    .split(/&&|\|\||[;|\n]/)
    .map((x) => x.trim())
    .find((x) => x && analyzeCommand(x).some((f) => f.rule === rule));
  return seg ?? cmd;
}

export function maxSeverity(findings: { severity: Severity }[]): Severity | null {
  const order: Severity[] = ["S0", "S1", "S2", "S3"];
  let best = -1;
  for (const f of findings) best = Math.max(best, order.indexOf(f.severity));
  return best < 0 ? null : order[best];
}
