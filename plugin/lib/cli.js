#!/usr/bin/env node
/**
 * The watchful CLI: what the plugin's hooks and skills run (plugin/hooks/hooks.json, plugin/skills). Each command
 * is one case in the switch at the end. Data lives under ~/.watchful; transcripts are only read.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runHook } from "./hook/run.js";
import { resumePlan } from "./hook/resume.js";
import { sweepPlan } from "./hook/sweep.js";
import { firstRun, scanAndSave, sessionStart } from "./firstrun/index.js";
import { AuditLog } from "./audit/log.js";
import { watchfulHome } from "./util/home.js";
import { undoPageFix } from "./fixes/index.js";
import { pageFixes } from "./fixes/saved.js";
import { connectorFixes, connectorUse, renderConnectors, turnOffConnectors, undoConnectors, } from "./connectors/index.js";
import { recentSessions } from "./scan/index.js";
import { claudeProjectsDir } from "./transcript/index.js";
import { quiet } from "./quiet/index.js";
import { logFeedback, writeShare } from "./feedback/index.js";
import { digestSession, digestWeek } from "./digest/index.js";
import { estimateTokens, renderSession, renderWeek as renderWeekDigest } from "./digest/render.js";
import { NoReview, reviewInput } from "./review/input.js";
import { waiting } from "./review/changes.js";
import { markReview, pickReview, undoable, undoableFixes, undoRule } from "./review/marks.js";
import { loadReviews, saveReports } from "./review/store.js";
import { reviewPage } from "./review/page.js";
import { renderReviewPage } from "./review/render.js";
import { answerOffer, askSkill, listOffers, park, renderOffers, } from "./offers/index.js";
import { setReview } from "./review/offer.js";
import { addPair, answerPick, PAIR_SEPARATOR, startPick } from "./offers/pick.js";
import { offMessage, turnOff, turnOn } from "./off/index.js";
import { dayFlag, flagValue, intFlag } from "./util/args.js";
import { writeAtomic } from "./util/fs.js";
import { readStdin, spawnDetached } from "./util/proc.js";
import { fileURLToPath } from "node:url";
import { DAY_MS, localDay } from "./util/time.js";
async function cmdScan(args) {
    const daysArg = args.find((a) => a.startsWith("--days="));
    const days = intFlag(daysArg?.split("=")[1], "--days", 30);
    const started = Date.now();
    const { result: r, offers, connectorOffers, file } = await scanAndSave(watchfulHome(), days);
    if (args.includes("--quiet"))
        return;
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const skills = r.skillCandidates.slice(0, 6).map((c) => `  ${c.name.padEnd(36)} ${String(c.occurrences).padStart(3)} runs  ` +
        `${String(c.sessions).padStart(3)} sessions  ${c.kind}${c.existing ? `  (covered by ${c.existing})` : ""}`);
    console.log([
        `watchful scan: last ${days} days, ${r.corpus.files} files, ${r.corpus.sessions} sessions, ${secs}s (read-only)`,
        ``,
        `routines found ${r.skillCandidates.length} (${offers.length} newly parked as skill offers)`,
        ...skills,
        ``,
        `projects with claude.ai connectors ${r.connectors.length} ` +
            `(${connectorOffers.length} newly parked as connector offers)`,
        ``,
        `saved  ${file}`,
    ].join("\n"));
}
/** `/watchful:undo [id]`: undo one saved fix, or list the ones that can be undone. */
async function cmdUndo(id) {
    const home = watchfulHome();
    const rule = id ? await undoRule(home, id) : undefined;
    if (rule)
        return rule;
    const page = id ? await undoPageFix(home, id) : undefined;
    if (page)
        return page;
    const connectors = id ? await undoConnectors(home, id) : undefined;
    if (connectors)
        return connectors;
    const saved = (await pageFixes(home)).map((f) => `  ${f.id}  fix from the old page: ${f.applied.file}`);
    for (const o of await connectorFixes(home)) {
        saved.push(`  ${o.id}  claude.ai connectors turned off: ${o.applied.file}`);
    }
    const reviews = await loadReviews(home);
    for (const r of undoable(reviews))
        saved.push(`  ${r.id}  rule from a review: ${r.decision.applied.file}`);
    for (const { id: fix, fix: f } of undoableFixes(reviews)) {
        saved.push(`  ${fix}  fix from a review: ${f.applied.file}`);
    }
    const head = id ? `No saved fix has the id ${id}.` : "Which one? Run /watchful:undo <id>.";
    if (saved.length)
        return `${head}\n${saved.join("\n")}`;
    return "There is no saved fix to undo. Watchful saves one when you say yes to a rule or a fix in a review. " +
        "To get a review: /watchful:week";
}
/**
 * `watchful connectors [--days=N]`: the claude.ai connectors each project loaded and called (ADR-0061 item 1).
 * `watchful connectors off <id>`: the user's yes to a connector offer.
 */
async function cmdConnectors(args) {
    if (args[0] === "off") {
        return args[1] ? turnOffConnectors(watchfulHome(), args[1]) : "usage: watchful connectors off <id>";
    }
    const days = intFlag(args.find((a) => a.startsWith("--days="))?.split("=")[1], "--days", 30);
    return renderConnectors(connectorUse(await recentSessions(claudeProjectsDir(), days)), days);
}
/**
 * `/watchful:feedback <text>`: save it as one note. The skill sends the text on stdin through a quoted heredoc,
 * so an apostrophe or a `$` in it reaches here as typed.
 */
async function cmdNote(args) {
    let text = args.join(" ");
    if (!text && !process.stdin.isTTY)
        for await (const c of process.stdin)
            text += String(c);
    text = text.trim().slice(0, 2000);
    if (!text)
        return "Nothing to save. Type your feedback after the command: /watchful:feedback <what you think>";
    if (!(await logFeedback(watchfulHome(), { kind: "note", text }))) {
        return `Your feedback was not saved: Watchful could not write to ${watchfulHome()}. ` +
            "Next: check that folder exists and is yours to write to, then send it again.";
    }
    return "Thanks. Saved on this machine. /watchful:share puts it in the file you send.";
}
/**
 * The plugin's SessionStart hook. A new session gets a line for the user and a detached job; a new session or
 * one that follows /clear also gets the path of a fresh handoff note, the only part Claude sees. Never blocks.
 */
async function cmdSessionStart() {
    try {
        const home = watchfulHome();
        const raw = process.stdin.isTTY ? "" : await readStdin();
        const plan = await sessionStart(home);
        if (plan.job) {
            const argv = [...process.execArgv, process.argv[1], plan.job, ...(plan.job === "scan" ? ["--quiet"] : [])];
            await spawnDetached(home, plan.job, process.execPath, argv);
        }
        const resume = await resumePlan(home, raw);
        const sweep = await sweepPlan(home, raw);
        if (sweep.moved) {
            await new AuditLog(join(home, "audit")).append("handoff-swept", { cwd: sweep.cwd, count: sweep.moved });
        }
        const message = [plan.message, resume.message, sweep.message].filter(Boolean).join("\n");
        const out = {};
        if (message)
            out.systemMessage = message;
        if (resume.context)
            out.hookSpecificOutput = { hookEventName: "SessionStart", additionalContext: resume.context };
        if (Object.keys(out).length)
            process.stdout.write(`${JSON.stringify(out)}\n`);
    }
    catch {
        /* never block the session */
    }
}
async function cmdFirstRun() {
    const r = await firstRun(watchfulHome());
    console.log(`first run: ${r.sessions ?? 0} sessions scanned`);
}
async function cmdHookRun() {
    const input = await readStdin();
    try {
        const r = await runHook(input, watchfulHome(), launcher());
        // The same shape session start uses: a line for the user, and a note for Claude (ADR-0058 item 1).
        const out = {};
        if (r.message)
            out.systemMessage = r.message;
        if (r.context)
            out.hookSpecificOutput = { hookEventName: "UserPromptSubmit", additionalContext: r.context };
        if (Object.keys(out).length)
            process.stdout.write(`${JSON.stringify(out)}\n`);
    }
    catch {
        /* never block the agent */
    }
}
async function cmdAudit(args) {
    const log = new AuditLog(join(watchfulHome(), "audit"));
    if (args[0] === "verify") {
        const v = await log.verify();
        if (!v.entries && v.broken === null) {
            console.log("The audit log is empty: nothing has been logged yet. " +
                "Watchful adds an entry when it flags something Claude ran or shows an offer.");
        }
        else {
            console.log(v.broken === null
                ? `audit chain intact: ${v.entries} entries`
                : `audit chain BROKEN at seq ${v.broken} (${v.entries} entries verified before it)`);
        }
        return;
    }
    console.log("usage: watchful audit verify");
}
/** `watchful digest --session <id> | --week [--since YYYY-MM-DD]`: the reviewer's input, built without a model. */
async function cmdDigest(args) {
    const id = flagValue(args, "--session");
    const since = flagValue(args, "--since");
    if (!id && !args.includes("--week") && !since) {
        return "usage: watchful digest --session <id> | --week [--since YYYY-MM-DD]";
    }
    let text;
    if (id)
        text = renderSession(await digestSession(watchfulHome(), id));
    else {
        const day = since ? dayFlag(since, "--since") : localDay(new Date(Date.now() - 6 * DAY_MS));
        text = renderWeekDigest(await digestWeek(watchfulHome(), new Date(`${day}T00:00`).toISOString()));
    }
    return args.includes("--count") ? `${text}\n\n(about ${estimateTokens(text).toLocaleString("en-US")} tokens)` : text;
}
/** `watchful review-save [--session <id>]`: read finished reviewer reports back from their transcripts. */
async function cmdReviewSave(args) {
    const id = flagValue(args, "--session");
    const gained = await saveReports(watchfulHome(), id ? [id] : []);
    if (!gained.length)
        return "No new review to save. One is saved after /watchful:review finishes its report.";
    return gained
        .map((r) => `Saved review ${r.id} (${r.scope}, ${r.report.format}, ${r.report.scores.length} scores).`)
        .join("\n");
}
/**
 * `/watchful:review`'s input. Its only caller is that command, so each one is one review asked for; the user's
 * words arrive on stdin. When there is nothing to review yet, or the input could not be built, the reviewer is
 * handed the answer to pass on as written (ADR-0056 item 3): no digest, no review saved, none counted.
 */
async function cmdReviewInput(args) {
    const home = watchfulHome();
    try {
        const typed = process.stdin.isTTY ? "" : await readStdin();
        // `/watchful:week` is the review with "week" in front. A setting word alone saves the setting and reviews nothing.
        const week = args.includes("--week");
        const setting = week ? await weekSetting(home, typed) : undefined;
        if (setting) {
            return `${setting}\n\nThere is nothing to review. ` +
                "Reply with the line above exactly as written, and nothing else.";
        }
        const asked = week ? `week ${typed}` : typed;
        await saveReports(home).catch(() => undefined);
        const text = await reviewInput(home, asked, flagValue(args, "--session"));
        await logFeedback(home, { kind: "review" });
        return text;
    }
    catch (e) {
        const said = e instanceof NoReview
            ? e.message
            : `Watchful could not build the review: ${e.message}\n` +
                "Next: try /watchful:review again. If it keeps failing, type /watchful:feedback and say what you saw.";
        return `${said}\n\nThere is nothing to review. Reply with the lines above exactly as written, and nothing else.`;
    }
}
/**
 * The week review's setting, from the words after `/watchful:week` or `watchful week`: `off`, `ask`, or
 * `always` with an optional `short` or `full`. Undefined when the words are anything else.
 */
async function weekSetting(home, typed) {
    const words = typed.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const mode = words.find((w) => w === "off" || w === "ask" || w === "always");
    const size = words.find((w) => w === "short" || w === "full");
    if (!mode || words.length > (size ? 2 : 1))
        return undefined;
    return setReview(home, mode, mode === "always" ? size : undefined);
}
/** The launcher as Claude's shell must call it, so the command matches what the mark skill pre-approves. */
function launcher() {
    const bin = join(fileURLToPath(import.meta.url), "..", "..", "bin", "watchful");
    return existsSync(bin) ? bin : "watchful";
}
/**
 * `/watchful:mark <words>`. With no flag: save any finished report, then print the review to mark and the
 * command that saves the marks. With --save: read the marks as JSON on stdin and save them.
 */
async function cmdMark(args) {
    const home = watchfulHome();
    const sessionId = flagValue(args, "--session");
    if (args.includes("--save")) {
        let input;
        try {
            input = JSON.parse(await readStdin());
        }
        catch {
            return "Nothing was saved: the marks were not readable JSON.";
        }
        return markReview(home, input, sessionId);
    }
    await saveReports(home, sessionId ? [sessionId] : []);
    const all = await loadReviews(home);
    const r = pickReview(all, undefined, sessionId);
    if (!r?.report)
        return "There is no saved review to mark yet. Run /watchful:review first.";
    const open = waiting(all.filter((x) => x.report), undefined, r.scope === "week" ? r : undefined)
        .map((t) => `  review ${t.review.id}, ${t.on}: ${t.text}`);
    const asks = open.length
        ? ["", "A keep, change or drop can be saved on these (only the ones the user's words cover):", ...open]
        : [];
    const fixes = (r.fixes ?? [])
        .filter((f) => !f.answer)
        .map((f) => `  fix ${f.n}: ${f.kind} for ${f.project}, ${f.file}`);
    if (fixes.length) {
        asks.push("", "A yes or no can be saved on these fixes (only the ones the user's words cover):", ...fixes);
    }
    const verdict = {
        review: "<id from the list above>",
        on: "habit",
        answer: "keep",
        tried: true,
        why: "<their words>",
    };
    const marked = r.marks ? `marked ${localDay(new Date(r.marks.at))}; new marks are added to those` : "not marked yet";
    const more = {
        ...(open.length ? { verdicts: [verdict] } : {}),
        ...(fixes.length ? { fixes: [{ n: 1, answer: "yes" }] } : {}),
    };
    const example = { review: r.id, said: "<the user's words>", overall: "right", rule: "yes", ...more };
    return [
        `Review ${r.id} (${r.scope}, asked ${new Date(r.at).toLocaleString()}), ${marked}.`,
        "",
        r.report.text,
        ...asks,
        "",
        "To save the marks, run:",
        `${launcher()} mark --save <<'WATCHFUL_MARKS'`,
        JSON.stringify(example),
        "WATCHFUL_MARKS",
    ].join("\n");
}
/**
 * `/watchful:page`: write the newest saved review (or the one named) as a page for Claude to publish as an
 * Artifact (ADR-0050). The file is named by the review id, so publishing it again keeps the same link.
 */
async function cmdPage(args) {
    const home = watchfulHome();
    const sessionId = flagValue(args, "--session");
    await saveReports(home, sessionId ? [sessionId] : []);
    const named = flagValue(args, "--review") ?? args.find((a) => /^\d{4}-\d{2}-\d{2}-\d+$/.test(a));
    const r = pickReview(await loadReviews(home), named, sessionId);
    const page = r && reviewPage(r);
    if (!r || !page)
        return "There is no saved review to show yet. Run /watchful:review first.";
    const file = join(home, "pages", `review-${r.id}.html`);
    await writeAtomic(file, renderReviewPage(page));
    const scope = r.scope === "week" ? "week" : "session";
    return [
        `Page for review ${r.id} (${scope}): ${file}`,
        `Description: Watchful's ${scope} review ${r.id}: what went well, what could be better, and what to do next.`,
    ].join("\n");
}
/**
 * `watchful offer list | ask | park | answer`: changes parked for another project (ADR-0042), skill offers
 * (ADR-0044, ADR-0045).
 */
async function cmdOffer(args) {
    const home = watchfulHome();
    const [sub, id, reply] = args;
    if (sub === "list" || !sub)
        return renderOffers(await listOffers(home));
    if (sub === "answer") {
        const replies = ["yes", "no", "later", "covered"];
        if (!id || !replies.includes(reply)) {
            return `usage: watchful offer answer <id> ${replies.join("|")} [--note <text>]`;
        }
        return answerOffer(home, id, reply, flagValue(args, "--note"));
    }
    if (sub === "ask") {
        // `/watchful:skill`: the user's words arrive on stdin through a quoted heredoc, as typed.
        const words = process.stdin.isTTY ? "" : await readStdin();
        const o = await askSkill(home, process.cwd(), flagValue(args, "--session") ?? "", words.slice(0, 2000));
        return [
            `Watchful saved the ask as ${o.id}.`,
            `When the user has answered on the draft, run: ${launcher()} offer answer ${o.id} yes|no [--note <text>]`,
        ].join("\n");
    }
    if (sub === "park") {
        const [project, text, why] = ["--project", "--text", "--why"].map((f) => flagValue(args, f));
        const [command, output] = ["--when-command", "--when-output"].map((f) => flagValue(args, f));
        if (!project || !text || !why || Boolean(command) !== Boolean(output)) {
            return "usage: watchful offer park --project <dir> --text <change> --why <reason> " +
                "[--approved YYYY-MM-DD] [--when-command <regex> --when-output <regex>]";
        }
        const approved = flagValue(args, "--approved");
        const approvedAt = approved ? new Date(`${dayFlag(approved, "--approved")}T12:00`).toISOString() : undefined;
        const o = await park(home, {
            project,
            text,
            why,
            approvedAt,
            when: command && output ? { command, output } : undefined,
        });
        return `Parked ${o.id}.\n\n${renderOffers([o])}`;
    }
    return "usage: watchful offer list | ask | park ... | answer <id> yes|no|later";
}
/** `watchful pick start | add | answer`: the blind pick made before a skill is installed (ADR-0046). */
async function cmdPick(args) {
    const home = watchfulHome();
    const [sub, id, nth, choice] = args;
    const usage = "usage: watchful pick start <offer-id> | add <offer-id> <case> [--name <skill>] | " +
        "answer <offer-id> <case> left|right|same";
    if (sub === "start" && id)
        return startPick(home, id, process.cwd(), launcher());
    const n = Number(nth);
    if (!id || !Number.isInteger(n) || n < 1)
        return usage;
    if (sub === "add") {
        // Plain text on stdin with one separator line, so quotes and newlines in a report need no escaping.
        const [first, ...others] = (await readStdin()).split(PAIR_SEPARATOR);
        const reports = { with: first, without: others.join(PAIR_SEPARATOR) };
        return addPair(home, id, n, reports, flagValue(args, "--name") ?? "");
    }
    if (sub === "answer" && ["left", "right", "same"].includes(choice)) {
        return answerPick(home, id, n, choice, launcher());
    }
    return usage;
}
/**
 * What a failed command prints: the reason in one line and a next step (ADR-0056 item 2). A wrong flag already
 * says what it needs. Anything else is most often a file under the home folder that could not be read or written.
 */
function failure(e) {
    const err = e;
    if (!err?.code)
        return err?.message ?? String(e);
    return [
        `Watchful could not read or write its files in ${watchfulHome()} (${err.code}${err.path ? `: ${err.path}` : ""}).`,
        "Next: check that folder exists and is yours to write to, then try again. Nothing else was changed.",
    ].join("\n");
}
// Run one command. Anything it throws is caught here, so no command ends in a stack trace.
const [, , cmd, ...rest] = process.argv;
try {
    switch (cmd) {
        case "scan":
            await cmdScan(rest);
            break;
        case "session-start":
            await cmdSessionStart();
            break;
        case "first-run":
            await cmdFirstRun();
            break;
        case "hook-run":
            await cmdHookRun();
            break;
        case "audit":
            await cmdAudit(rest);
            break;
        case "off":
            console.log(offMessage(await turnOff(watchfulHome())));
            break;
        case "on":
            console.log((await turnOn(watchfulHome()))
                ? "Watchful is on. It starts watching again from the next thing Claude does."
                : "Watchful is already on.");
            break;
        case "undo":
            console.log(await cmdUndo(rest[0]));
            break;
        case "quiet":
            console.log(await quiet(watchfulHome(), { sessionId: flagValue(rest, "--session"), today: rest.includes("today") }));
            break;
        case "note":
            console.log(await cmdNote(rest));
            break;
        case "share": {
            const r = await writeShare(watchfulHome());
            console.log(`Saved ${r.path}\n${r.summary}\nSend that file to the person who asked you to try Watchful.`);
            break;
        }
        case "digest":
            console.log(await cmdDigest(rest));
            break;
        case "week":
            console.log((await weekSetting(watchfulHome(), rest.join(" "))) ?? "usage: watchful week off | ask | always [short]");
            break;
        case "review-input":
            console.log(await cmdReviewInput(rest));
            break;
        case "review-save":
            console.log(await cmdReviewSave(rest));
            break;
        case "mark":
            console.log(await cmdMark(rest));
            break;
        case "page":
            console.log(await cmdPage(rest));
            break;
        case "offer":
            console.log(await cmdOffer(rest));
            break;
        case "pick":
            console.log(await cmdPick(rest));
            break;
        case "connectors":
            console.log(await cmdConnectors(rest));
            break;
        default:
            console.log("usage: watchful <command>\n\n" +
                "  scan [--days=N]  the daily scan: routines with no skill, parked as skill offers; " +
                "writes ~/.watchful/reports/scan-<date>.json\n" +
                "  off | on         kill switch: stop watching; approved fixes stay\n" +
                "  quiet [today] [--session <id>]   pause the in-chat notes for one session or today\n" +
                "  undo [<id>]      undo a fix you approved, or list them\n" +
                "  note <text>      save feedback on Watchful;  share: write the feedback export to send\n" +
                "  digest --session <id> | --week [--since YYYY-MM-DD] [--count]   " +
                "what a review reads: each prompt and the work it caused; no model\n" +
                "  review-input [--session <id>]   what /watchful:review reads: " +
                `the digest for this session, a named one, or "week" (words on stdin)\n` +
                "  review-save [--session <id>]   read finished reviews back from the reviewer's transcripts " +
                "into ~/.watchful/reviews/self/\n" +
                "  mark [--session <id>] [--save]   what /watchful:mark reads: the review to mark; " +
                "--save takes the marks as JSON on stdin\n" +
                "  page [--session <id>] [--review <id>]   what /watchful:page reads: " +
                "the newest review written as a page to publish\n" +
                "  offer list | ask | park ... | answer <id> yes|no|later   " +
                "changes parked for another project, and skill offers\n" +
                "  pick start | add | answer   the blind pick made before a skill is installed\n" +
                "  connectors [--days=N] | off <id>   claude.ai connectors each project loads and calls; " +
                "off: the yes to a connector offer\n" +
                "  audit verify     check the hash chain of ~/.watchful/audit/");
            process.exit(cmd ? 1 : 0);
    }
}
catch (e) {
    console.error(failure(e));
    process.exit(1);
}
