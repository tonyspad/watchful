/** Small text and collection helpers that several modules share. */

/** Collapse runs of whitespace, newlines included, to single spaces. */
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** One line, cut to at most `n` characters with a trailing "…". */
export function clip(s: string, n: number): string {
  const one = oneLine(s);
  return one.length <= n ? one : `${one.slice(0, n - 1).trimEnd()}…`;
}

/** First letter upper case; an empty string stays empty. */
export const capitalize = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** "1 file", "2 files"; pass `many` for an irregular plural. */
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** A path under the user's home folder written with "~"; any other path as it is. */
export const tilde = (p: string, userHome: string): string =>
  p.startsWith(`${userHome}/`) ? `~${p.slice(userHome.length)}` : p;

/** Median; the mean of the middle pair for an even count, NaN for none. */
export function median(xs: number[]): number {
  const s = [...xs].sort((p, q) => p - q);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Append `v` to the list at `k`, creating it. Replaces `m.set(k, [...(m.get(k) ?? []), v])`, which copies each
 * time.
 */
export function pushTo<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}

/** `s` as a literal inside a RegExp. */
export const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Shared items over all items of two sets: 1 when they are the same, 0 when nothing is shared. */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
