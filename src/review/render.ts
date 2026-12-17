/**
 * The HTML for a review page (ADR-0050). Data comes from `page.ts`; nothing here reads a review. One page, no
 * scripts, light and dark from the same tokens, published by Claude as an Artifact from /watchful:page.
 *
 * The page asks no other site for anything: no web fonts, images or scripts (ADR-0063 item 7). The named
 * fonts are used when the reader has them, and the system's own otherwise.
 */
import { esc } from "../util/html.js";
import type { PageItem, PageSection, ReviewPage } from "./page.js";

const STYLE = `
:root{--bg:#f5f6f8;--surface:#fff;--fg:#161a20;--muted:#5b6472;--line:#e2e5ea;--accent:#3b5bdb;--good:#1f8a53;
--good-bg:#e6f4ec;--warn:#b4630c;--warn-bg:#fdf1e2;--track:#e8ebf0;--display:"Space Grotesk",system-ui,sans-serif;
--body:"Inter",system-ui,sans-serif;--mono:"JetBrains Mono",ui-monospace,monospace}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#0d0f12;--surface:#161a20;--fg:#e8ebf0;
--muted:#98a1ae;--line:#262c35;--accent:#7b96ff;--good:#4cc283;--good-bg:#14261c;--warn:#f0a24a;--warn-bg:#2a1f12;
--track:#232831;color-scheme:dark}}
:root[data-theme="dark"]{--bg:#0d0f12;--surface:#161a20;--fg:#e8ebf0;--muted:#98a1ae;--line:#262c35;--accent:#7b96ff;
--good:#4cc283;--good-bg:#14261c;--warn:#f0a24a;--warn-bg:#2a1f12;--track:#232831;color-scheme:dark}
body{background:var(--bg);color:var(--fg);font:15px/1.55 var(--body)}
.wrap{max-width:880px;margin:0 auto;padding-block:40px 64px;padding-left:max(16px,env(safe-area-inset-left,0px));
padding-right:max(16px,env(safe-area-inset-right,0px));display:grid;gap:36px}
h1,h2,h3{font-family:var(--display);text-wrap:balance;margin:0}
h1{font-size:1.9rem;line-height:1.2}h2{font-size:1.2rem;display:flex;align-items:center;gap:10px}
h3{font-size:1rem;font-weight:600}p{margin:0}
.eyebrow{font:500 .75rem var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
header,section{display:grid;gap:12px}.muted{color:var(--muted)}
.dot{width:10px;height:10px;border-radius:50%;flex:none;background:var(--accent)}
.good .dot{background:var(--good)}.better .dot{background:var(--warn)}
.grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:16px;display:grid;gap:8px;
align-content:start;min-width:0}
.good .card{border-top:3px solid var(--good)}.better .card{border-top:3px solid var(--warn)}
.card p{color:var(--muted);font-size:.9rem}
.big{font:700 1.7rem var(--display);font-variant-numeric:tabular-nums;color:var(--warn);line-height:1}
.big small{font-size:.9rem;color:var(--muted);font-weight:500}
.bar{height:8px;border-radius:4px;background:var(--track);overflow:hidden}
.bar i{display:block;height:100%;background:var(--warn);border-radius:4px}
.q{color:var(--fg)}
code{font:500 .85em var(--mono);background:var(--track);padding:1px 5px;border-radius:4px}
.todo{display:grid;gap:10px}
.item{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:14px 16px;display:grid;
grid-template-columns:120px 1fr;gap:14px;align-items:start}
.item>div{min-width:0;display:grid;gap:4px}.item p{font-size:.92rem}
.chip{font:500 .68rem var(--mono);letter-spacing:.05em;text-transform:uppercase;padding:4px 8px;border-radius:999px;
text-align:center;background:var(--track);color:var(--fg)}
.chip.habit{background:var(--good-bg);color:var(--good)}
.chip.tweak,.chip.skill{background:color-mix(in srgb,var(--accent) 14%,transparent);color:var(--accent)}
.chip.ask,.chip.drop{background:var(--warn-bg);color:var(--warn)}
.counts{font:500 .75rem var(--mono);color:var(--muted)}
footer{color:var(--muted);font-size:.88rem;border-top:1px solid var(--line);padding-top:16px;display:grid;gap:6px}
@media (max-width:640px){.grid{grid-template-columns:1fr}.item{grid-template-columns:1fr;gap:8px}
.chip{justify-self:start}}
`;

/** Escaped text with quotes, `code` and short session ids set apart. The words stay as the reviewer wrote them. */
function inline(text: string): string {
  return esc(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/&quot;(.+?)&quot;/g, '<span class="q">&quot;$1&quot;</span>')
    .replace(/\(([0-9a-f]{8})\)/g, "(<code>$1</code>)");
}

const CHIPS: Record<string, [string, string]> = {
  "Habit to try": ["habit", "Habit"],
  "One rule for Claude": ["rule", "Rule"],
  "Last week's habit": ["ask", "Your call"],
  Skill: ["skill", "Skill"],
  Tweak: ["tweak", "Tweak"],
  Drop: ["drop", "Drop"],
};

function figure(it: PageItem): string {
  if (!it.figure) return "";
  const { n, of } = it.figure;
  const width = Math.round((n / of) * 100);
  return (
    `<div class="big">${n} <small>of ${of}</small></div>` +
    `<div class="bar" aria-label="${n} of ${of}"><i style="width:${width}%"></i></div>`
  );
}

function card(it: PageItem, kind: PageSection["kind"]): string {
  const head = it.lead ? `<h3>${inline(it.lead)}</h3>` : "";
  const fig = kind === "better" ? figure(it) : "";
  const counts = it.counts ? `<div class="counts">Watchful counts: ${esc(it.counts)}</div>` : "";
  return `<div class="card">${head}${fig}<p>${inline(it.body)}</p>${counts}</div>`;
}

function row(it: PageItem): string {
  const [cls, label] = CHIPS[it.kind ?? ""] ?? ["", it.lead ?? "Note"];
  const counts = it.counts ? `<div class="counts">Watchful counts: ${esc(it.counts)}</div>` : "";
  return (
    `<div class="item"><span class="chip ${cls}">${esc(label)}</span>` +
    `<div><p>${inline(it.body)}</p>${counts}</div></div>`
  );
}

function section(s: PageSection): string {
  const notes = s.notes.map((n) => `<p class="muted">${inline(n)}</p>`).join("");
  const items = s.kind === "todo"
    ? `<div class="todo">${s.items.map(row).join("")}</div>`
    : `<div class="grid">${s.items.map((it) => card(it, s.kind)).join("")}</div>`;
  return `<section class="${s.kind}"><h2><span class="dot"></span>${esc(s.heading)}</h2>${notes}${items}</section>`;
}

/** The whole page. The Artifact tool wraps it in the document skeleton, so it starts at <title>. */
export function renderReviewPage(p: ReviewPage): string {
  const intro = p.intro.map((l) => `<p class="muted">${inline(l)}</p>`).join("");
  const footer = p.footer.length ? `<footer>${p.footer.map((l) => `<p>${inline(l)}</p>`).join("")}</footer>` : "";
  return [
    `<title>Watchful Review ${esc(p.id)}</title>`,
    `<meta name="claude:viewport-fit-sides" content="cover">`,
    `<style>${STYLE}</style>`,
    `<div class="wrap"><header><div class="eyebrow">${esc(p.eyebrow)} · ${esc(p.id)}</div>`,
    `<h1>${inline(p.title)}</h1>${intro}</header>`,
    p.sections.map(section).join(""),
    `${footer}</div>`,
  ].join("\n");
}
