import { beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connectorFixes,
  connectorUse,
  parkConnectorOffers,
  renderConnectors,
  turnOffConnectors,
  undoConnectors,
  worthOffer,
  type ProjectConnectors,
} from "../src/connectors/index.js";
import { buildSession, connectorName, type Session } from "../src/model/session.js";
import { listOffers, offerContext, offerMessage, readOffer, takeOffer } from "../src/offers/index.js";
import { withKey, withoutKey } from "../src/fixes/askrules.js";

const KEY = "disableClaudeAiConnectors";
const T0 = new Date("2026-12-09T10:00:00Z");

/** One transcript line per record, the shapes Claude Code wrote on 2026-12-09. */
const tools = (names: string[]) => ({ type: "attachment", attachment: { type: "deferred_tools_delta", addedNames: names } });
const servers = (names: string[]) => ({ type: "attachment", attachment: { type: "mcp_instructions_delta", addedNames: names } });
const call = (name: string) => ({ type: "assistant", message: { id: `m-${name}`, content: [{ type: "tool_use", id: name, name, input: {} }] } });

describe("connector names (ADR-0061 item 1)", () => {
  it("reads a connector from a tool or a server name, and nothing else", () => {
    expect(connectorName("mcp__claude_ai_Google_Drive__search_files")).toBe("Google Drive");
    expect(connectorName("claude.ai Google Drive")).toBe("Google Drive");
    expect(connectorName("mcp__11111111-2222-4333-8444-555555555555__send_message")).toBeUndefined();
    expect(connectorName("mcp__claude-in-chrome__navigate")).toBeUndefined();
    expect(connectorName("Bash")).toBeUndefined();
  });
});

describe("counting connectors per project", () => {
  let dir: string;
  let home: string;
  let proj: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "wf-conn-"));
    home = join(dir, "home");
    proj = join(home, "projects", "workshop");
    await mkdir(join(proj, ".git"), { recursive: true });
  });

  async function session(name: string, records: object[], cwd = proj, isSubagent = false): Promise<Session> {
    const path = join(dir, `${name}.jsonl`);
    const lines = [{ type: "user", cwd, message: { content: "hi" } }, ...records];
    await writeFile(path, lines.map((r) => JSON.stringify(r)).join("\n"));
    return buildSession({ path, projectSlug: "p", sessionId: name, isSubagent, mtimeMs: 1 });
  }

  it("counts sessions that loaded connectors, every call, and skips connectors the desktop app delivers", async () => {
    const loaded = [tools(["mcp__claude_ai_Gmail__search_threads", "Bash"]), servers(["claude.ai Asana", "local-tools"])];
    const sessions = [
      await session("a", [...loaded, call("mcp__claude_ai_Gmail__search_threads")]),
      await session("b", loaded),
      await session("c", [servers(["11111111-2222-4333-8444-555555555555"])]),
      await session("d", [call("mcp__claude_ai_Gmail__get_thread")], proj, true),
      await session("e", loaded, home),
    ];
    expect(sessions[0].connectors).toEqual(["Gmail", "Asana"]);
    expect(connectorUse(sessions, home)).toEqual([
      { root: proj, names: ["Gmail", "Asana"], calls: { Gmail: 2 }, sessions: 2, total: 3 },
    ]);
  });

  it("offers at 10 sessions or more and under 1 call per 20 of them (ADR-0061 item 2)", () => {
    const use = (sessions: number, calls: number) => ({ names: ["Gmail"], calls: { Gmail: calls }, sessions, total: sessions });
    expect(worthOffer(use(122, 3))).toBe(true);
    expect(worthOffer(use(9, 0))).toBe(false);
    expect(worthOffer(use(40, 2))).toBe(false);
    expect(worthOffer(use(41, 2))).toBe(true);
  });
});

describe("the connector offer and its fix", () => {
  let wf: string;
  let user: string;
  let proj: string;
  const workshop = (root: string): ProjectConnectors => ({
    root, names: ["Gmail", "Google Drive", "Asana"], calls: { Gmail: 2 }, sessions: 122, total: 133,
  });
  const local = () => join(proj, ".claude", "settings.local.json");
  beforeEach(async () => {
    const dir = await mkdtemp(join(tmpdir(), "wf-conn-offer-"));
    wf = join(dir, "watchful");
    user = join(dir, "user");
    proj = join(dir, "workshop");
    await mkdir(join(proj, ".claude"), { recursive: true });
  });

  it("is parked once, shown at the next prompt in its project only, and names what was used", async () => {
    expect(await parkConnectorOffers(wf, [workshop(proj)], T0, user)).toEqual(["connectors-workshop"]);
    expect(await parkConnectorOffers(wf, [workshop(proj)], T0, user)).toEqual([]);
    expect(await takeOffer(wf, "/elsewhere", "s1", undefined, T0)).toBeUndefined();
    const o = await takeOffer(wf, join(proj, "src"), "s1", undefined, T0);
    expect(o?.id).toBe("connectors-workshop");
    expect(offerMessage(o!)).toBe(
      "Watchful: claude.ai connectors load here and are rarely used.\n" +
        "  Seen: 3 connectors in 122 of 133 sessions, used 2 times (Gmail 2)\n" +
        "  Next: Claude offers to turn them off for this project after this reply.",
    );
    const context = offerContext(o!, "/bin/watchful");
    expect(context).toContain("/bin/watchful connectors off connectors-workshop");
    expect(context).toContain("/watchful:undo connectors-workshop");
  });

  it("is not parked when any settings file already turns connectors off (ADR-0061 item 4)", async () => {
    await mkdir(join(user, ".claude"), { recursive: true });
    await writeFile(join(user, ".claude", "settings.json"), JSON.stringify({ [KEY]: true }));
    expect(await parkConnectorOffers(wf, [workshop(proj)], T0, user)).toEqual([]);
  });

  it("on yes writes the key into the local settings, keeps other settings, and undo puts the old text back", async () => {
    const before = `${JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }, null, 2)}\n`;
    await writeFile(local(), before);
    await parkConnectorOffers(wf, [workshop(proj)], T0, user);
    const out = await turnOffConnectors(wf, "connectors-workshop", T0);
    expect(out).toContain("/watchful:undo connectors-workshop");
    expect(JSON.parse(await readFile(local(), "utf8"))).toEqual({ permissions: { allow: ["Bash(ls)"] }, [KEY]: true });
    expect((await readOffer(wf, "connectors-workshop"))?.status).toBe("done");
    expect((await connectorFixes(wf)).map((o) => o.id)).toEqual(["connectors-workshop"]);
    expect(await undoConnectors(wf, "connectors-workshop", T0)).toContain("Undone.");
    expect(await readFile(local(), "utf8")).toBe(before);
    expect((await readOffer(wf, "connectors-workshop"))?.status).toBe("refused");
    expect(await connectorFixes(wf)).toEqual([]);
  });

  it("creates the file when there is none, and undo removes it again", async () => {
    await parkConnectorOffers(wf, [workshop(proj)], T0, user);
    await turnOffConnectors(wf, "connectors-workshop", T0);
    expect(JSON.parse(await readFile(local(), "utf8"))).toEqual({ [KEY]: true });
    await undoConnectors(wf, "connectors-workshop", T0);
    expect(existsSync(local())).toBe(false);
  });

  it("never touches a settings file that is not JSON", async () => {
    await writeFile(local(), "{ not json");
    await parkConnectorOffers(wf, [workshop(proj)], T0, user);
    expect(await turnOffConnectors(wf, "connectors-workshop", T0)).toContain("nothing was changed");
    expect(await readFile(local(), "utf8")).toBe("{ not json");
    expect((await listOffers(wf))[0].status).toBe("parked");
  });

  it("lists every project in the report and marks the ones offered", () => {
    const quiet = { ...workshop("/r/screenshots"), sessions: 2, total: 3, calls: {} };
    expect(renderConnectors([workshop("/r/workshop"), quiet], 30).split("\n")).toEqual([
      'claude.ai connectors by project, last 30 days ("offer": Watchful offers to turn them off there):',
      "  workshop                 3 connectors in 122 of 133 sessions, used 2 times (Gmail 2)  offer",
      "  screenshots              3 connectors in 2 of 3 sessions, never used",
    ]);
  });
});

describe("one settings key (ADR-0061 item 3)", () => {
  it("adds the key, keeps the rest, and takes out only the key", () => {
    const { after, added } = withKey('{"model":"opus"}', KEY);
    expect(added).toBe(true);
    expect(JSON.parse(after!)).toEqual({ model: "opus", [KEY]: true });
    expect(JSON.parse(withoutKey(after!, KEY)!)).toEqual({ model: "opus" });
    expect(withoutKey('{"model":"opus"}', KEY)).toBeUndefined();
    expect(withKey(`{"${KEY}":true}`, KEY).added).toBe(false);
    expect(withKey("[1]", KEY).after).toBeUndefined();
  });
});
