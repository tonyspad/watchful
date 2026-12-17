/**
 * The blind pick (ADR-0046): before a skill Watchful had a hand in is installed, the user compares what Claude
 * would do on their own past prompts with and without it, and picks without knowing which is which. Claude runs
 * the two versions in the session, read-only; this module chooses the cases, hides the sides, saves the picks
 * on the offer and says when the skill is kept. No model is called here.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { pickTally, projectOf, readOffer, save, type Offer, type PickCase } from "./index.js";
import { fileKind, historyPrompts, matchesIdea, PATH_RE, type HistoryPrompt } from "../routines/index.js";
import { DAY_MS } from "../util/time.js";
import { escapeRegExp } from "../util/text.js";

/** Cases in one pick. Two picks either way decide it, so the third is shown only on a split. */
const MAX_CASES = 3;
/** Each side of a pair is cut to this many words, so a pair is a short read. */
export const SIDE_WORDS = 120;
/** A draft the user asked to change is picked once more, then the answer stands. */
const MAX_ROUNDS = 2;
/** How far back a past prompt may be to serve as a case. */
const CASE_DAYS = 30;

/** The line between the two reports on `pick add`'s stdin: the run that followed the draft comes first. */
export const PAIR_SEPARATOR = "=== WITHOUT THE DRAFT ===";

export type Choice = "left" | "right" | "same";

/** What the run of the session's own request stands in for when no past prompt can be replayed. */
const THIS_SESSION = "(the request in this session that the skill is made from, in the user's own words)";

const NO_OFFER = (id: string) => `No skill offer has the id ${id}. Run: watchful offer list`;

/** The first pasted path in a prompt as a real path: shell escapes removed, `~` expanded. */
function pastedFile(prompt: string): string | undefined {
  const p = prompt.match(PATH_RE)?.[0];
  return p?.replace(/\\(.)/g, "$1").replace(/^~/, homedir());
}

/**
 * The kind of file handed over (its name up to the first number), or the prompt's first words when there is no
 * file.
 */
function kindOf(prompt: string): string {
  const name = pastedFile(prompt)?.split("/").pop();
  if (name) return fileKind(name);
  return prompt.toLowerCase().split(/\s+/).slice(0, 4).join(" ");
}

/**
 * Up to three of the user's past prompts that start this routine in this project: newest first, each a different
 * kind, and only prompts whose pasted file is still there to read.
 */
export function pickCases(
  o: Offer,
  history: HistoryPrompt[],
  project: string,
  now = Date.now(),
  exists = existsSync,
): PickCase[] {
  const match = o.skill?.match ?? [];
  const usable = history
    .filter((h) => h.project === project && h.timestamp && now - Date.parse(h.timestamp) < CASE_DAYS * DAY_MS)
    .filter((h) => matchesIdea(h.text, match))
    .filter((h) => {
      const f = pastedFile(h.text);
      return !f || exists(f);
    })
    .sort((a, b) => Date.parse(b.timestamp!) - Date.parse(a.timestamp!));
  const cases: PickCase[] = [];
  for (const h of usable) {
    const kind = kindOf(h.text);
    if (cases.length < MAX_CASES && !cases.some((c) => c.kind === kind)) cases.push({ prompt: h.text, kind });
  }
  return cases;
}

/** What Claude is told to do, with the cases. `bin` is the launcher as Claude's shell must call it. */
function steps(o: Offer, cases: PickCase[], bin: string): string {
  const k = o.skill!;
  const draft = k.draft
    ? ` An older draft is at ${k.draft}: check it against the cases below before reusing any of it.`
    : "";
  return [
    `Watchful blind pick for ${o.id}. Before this skill is installed, the user compares your work with and without it.`,
    "",
    `1. Build the draft with the skill-creator skill, in a temp folder. Install nothing yet.${draft}`,
    "2. Take the cases below in order. For each, start two subagents at once with the same brief: the case's prompt",
    "   exactly as written, then \"Read-only: change no file, push nothing, ingest nothing. Do the read-only steps,",
    `   then end with what you would change and the report you would give the user, in ${SIDE_WORDS} words or fewer.\"`,
    "   Tell one of the two, and only that one, to read the draft first and follow it.",
    `3. Save the pair: ${bin} pick add ${o.id} <case number> --name <the skill's name> <<'WATCHFUL_PAIR'`,
    "   <the report of the run that followed the draft>",
    `   ${PAIR_SEPARATOR}`,
    "   <the other report>",
    "   WATCHFUL_PAIR",
    "4. Show the user what that command prints, exactly as printed. Say nothing about which side used the skill.",
    `5. When they answer, run: ${bin} pick answer ${o.id} <case number> left|right|same`,
    "   and do what it prints. It says whether to go on to the next case or stop.",
    "",
    cases.length < MAX_CASES
      ? `Cases (${cases.length}; fewer than ${MAX_CASES} past prompts of different kinds could be replayed here):`
      : "Cases:",
    ...cases.map((c, i) => `${i + 1}. [${c.kind}] ${c.prompt}`),
  ].join("\n");
}

/** Start a pick, or the one extra round after a change: choose the cases, save them, and return Claude's steps. */
export async function startPick(
  home: string,
  id: string,
  cwd: string | undefined,
  bin: string,
  now = new Date(),
): Promise<string> {
  const o = await readOffer(home, id);
  if (!o?.skill) return NO_OFFER(id);
  const round = (o.pick?.round ?? 0) + 1;
  if (o.pick?.result === "kept") {
    return "This skill was already kept on the user's blind pick. Install it if it is not installed.";
  }
  if (o.pick && !o.pick.result) return steps(o, o.pick.cases, bin);
  if (round > MAX_ROUNDS) {
    return `This skill was not kept in ${MAX_ROUNDS} rounds. ` +
      `Record the user's answer: ${bin} offer answer ${id} no|later`;
  }
  let cases = pickCases(o, await historyPrompts(undefined, 4000), projectOf(cwd), now.getTime());
  if (!cases.length) cases = [{ prompt: sessionCase(o), kind: "this session" }];
  o.pick = { round, cases };
  await save(home, o);
  return steps(o, cases, bin);
}

/** The one case of a skill with no replayable past prompt: the work just done, named in the user's words if any. */
function sessionCase(o: Offer): string {
  const words = o.shown[0]?.reason === "asked" ? o.skill!.example : "";
  return words ? `${THIS_SESSION} "${words}"` : THIS_SESSION;
}

const LEAK_LINE = /Launching skill|\.claude\/skills\/|\/skills\/[\w.-]+\/SKILL\.md|^\s*(name|description|allowed-tools|argument-hint):/i;

/**
 * A report as the user sees it: lines that name the skill machinery dropped, the skill's name masked, cut to
 * `SIDE_WORDS`. Both sides go through this, so a masked word says nothing about which one had the skill.
 */
export function blind(text: string, skill: string): string {
  const kept = text.split("\n").filter((l) => !LEAK_LINE.test(l)).join("\n").trim();
  const masked = skill ? kept.replace(new RegExp(`\\b${escapeRegExp(skill)}\\b`, "gi"), "[name]") : kept;
  const words = masked.split(/(\s+)/);
  const cut = words.slice(0, SIDE_WORDS * 2 - 1).join("");
  return cut.length < masked.length ? `${cut} [cut at ${SIDE_WORDS} words]` : masked;
}

/** Save one case's two reports under a side chosen by coin, and return the pair for the user, sides unnamed. */
export async function addPair(
  home: string, id: string, n: number, reports: { with: string; without: string }, skill: string, coin = Math.random,
): Promise<string> {
  const o = await readOffer(home, id);
  const c = o?.pick?.cases[n - 1];
  if (!o || !c) return `${NO_OFFER(id)} (or it has no case ${n}; run pick start first).`;
  if (c.choice) return `Case ${n} already has the user's pick. Go on to the next case.`;
  if (!reports.with.trim() || !reports.without.trim()) {
    return `Both reports are needed on stdin: the run that followed the draft, ` +
      `a line "${PAIR_SEPARATOR}", then the other run.`;
  }
  c.withSide = coin() < 0.5 ? "left" : "right";
  const [a, b] = [blind(reports.with, skill), blind(reports.without, skill)];
  [c.left, c.right] = c.withSide === "left" ? [a, b] : [b, a];
  await save(home, o);
  return [
    `Case ${n} of ${o.pick!.cases.length}. Your prompt: ${c.prompt}`,
    "",
    "LEFT",
    c.left,
    "",
    "RIGHT",
    c.right,
    "",
    "Which would you rather have had: left, right, or same?",
  ].join("\n");
}

/** Whether the picks so far decide it: two for the skill keep it, and it is not kept once two cannot be reached. */
function verdict(o: Offer): "kept" | "not kept" | undefined {
  const { won, left } = pickTally(o.pick!);
  const need = Math.min(2, o.pick!.cases.length);
  if (won >= need) return "kept";
  return won + left < need ? "not kept" : undefined;
}

/** Save the user's pick for one case. Returns what Claude does next. */
export async function answerPick(home: string, id: string, n: number, choice: Choice, bin: string): Promise<string> {
  const o = await readOffer(home, id);
  const c = o?.pick?.cases[n - 1];
  if (!o || !c) return `${NO_OFFER(id)} (or it has no case ${n}).`;
  if (!c.withSide) return `Case ${n} has no saved pair yet. Run pick add for it first.`;
  c.choice = choice;
  const result = verdict(o);
  if (!result) {
    await save(home, o);
    return `Saved. Not decided yet: run case ${o.pick!.cases.findIndex((x) => !x.choice) + 1} the same way. ` +
      "Do not say which side was which.";
  }
  o.pick!.result = result;
  await save(home, o);
  const answered = o.pick!.cases.filter((x) => x.choice);
  const { won } = pickTally(o.pick!);
  const tally = `the skill's side was picked in ${won} of ${answered.length} ` +
    `${answered.length === 1 ? "case (one case only)" : "cases"}`;
  const sides = answered.map(
    (x) => `case ${o.pick!.cases.indexOf(x) + 1} [${x.kind}]: the skill was ${x.withSide}, they picked ${x.choice}`,
  );
  const reveal = `Tell the user the result and which side was which: ${sides.join("; ")}.`;
  if (result === "kept") {
    return [
      `Kept: ${tally}.`,
      reveal,
      "Now show the draft in full and install it on their yes. " +
        "If the skill pushes, deploys or sends anything outside this",
      "machine, first add a line to it: on its first real run, " +
        "tell the user it is the first real run before that step.",
      `Then run: ${bin} offer answer ${id} yes --note "<name> at <path>"`,
    ].join("\n");
  }
  const again = o.pick!.round < MAX_ROUNDS
    ? `change it (revise the draft, then run ${bin} pick start ${id} once more) or drop it`
    : "drop it, or leave it for later";
  return [
    `Not kept: ${tally}.`,
    reveal,
    `Install nothing. Ask the user: ${again}? On drop, run: ${bin} offer answer ${id} no`,
  ].join("\n");
}
