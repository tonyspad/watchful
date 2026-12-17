/** Command-line flag parsing. */

/** The value after `--name`, when it is a real value (a skill's unset substitution stays literal). */
export function flagValue(args: string[], name: string): string | undefined {
  const v = args[args.indexOf(name) + 1];
  return args.includes(name) && v && !v.startsWith("--") && !v.includes("${") ? v : undefined;
}

/** A whole-number flag value, `fallback` when absent. A value that is not a whole number throws a readable error. */
export function intFlag(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} needs a whole number, got "${raw}"`);
  return n;
}

/** A YYYY-MM-DD flag value; anything else throws a readable error. */
export function dayFlag(raw: string, name: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(raw))) {
    throw new Error(`${name} needs a date like 2026-10-01, got "${raw}"`);
  }
  return raw;
}
