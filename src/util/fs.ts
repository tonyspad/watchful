/**
 * File IO every store shares: atomic writes, and reads that skip a torn line or a corrupt file.
 *
 * Watchful's own files can hold prompts and shell commands, so they are private to the user: files 0600 and
 * folders 0700. A file that belongs to the user (a CLAUDE.md, a settings file) keeps the mode it has.
 */
import { appendFile, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const PRIVATE_FILE = 0o600;
export const PRIVATE_DIR = 0o700;

/** Create one of Watchful's own folders, and any missing parents, private to the user. */
export const privateDir = (dir: string): Promise<string | undefined> =>
  mkdir(dir, { recursive: true, mode: PRIVATE_DIR });

/** Write through a temp file and rename, so a reader never sees half a file. */
async function replaceFile(file: string, text: string, mode: number | undefined): Promise<void> {
  const tmp = `${file}.watchful-${process.pid}`;
  await writeFile(tmp, text, mode === undefined ? {} : { mode });
  await rename(tmp, file);
}

/** Write one of Watchful's own files: private to the user, and never seen half written. */
export async function writeAtomic(file: string, text: string): Promise<void> {
  await privateDir(dirname(file));
  await replaceFile(file, text, PRIVATE_FILE);
}

/** Add a line to one of Watchful's own files, private to the user. */
export async function appendPrivate(file: string, text: string): Promise<void> {
  await privateDir(dirname(file));
  await appendFile(file, text, { mode: PRIVATE_FILE });
}

/** Write a file that belongs to the user. It keeps the mode it had; a new one gets the system's default. */
export async function writeUserFile(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const had = await stat(file).catch(() => null);
  await replaceFile(file, text, had ? had.mode & 0o777 : undefined);
}

/** Parsed JSON, or `fallback` when the file is missing or does not parse. */
export async function readJsonOr<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** One parsed value per line. Blank lines and lines that do not parse (a torn append) are skipped. */
export function parseJsonl<T>(text: string): T[] {
  const out: T[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      /* torn line */
    }
  }
  return out;
}

/** `parseJsonl` of a file; a missing file is empty. */
export async function readJsonl<T>(file: string): Promise<T[]> {
  return parseJsonl<T>(await readFile(file, "utf8").catch(() => ""));
}

/** Every `*.json` in `dir`, sorted by name. A missing dir is empty; a file that does not parse is skipped. */
export async function readDirJson<T>(dir: string): Promise<T[]> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
  const all: (T | undefined)[] = await Promise.all(
    names.map((f) => readJsonOr<T | undefined>(join(dir, f), undefined)),
  );
  return all.filter((v): v is T => v !== undefined);
}
