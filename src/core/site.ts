import { FAVICON_LINK } from "./assets.js";
import type { AccountActivityQuery } from "./activity.js";
import { LINK_SOURCE_BYTES, type Backlinks } from "./backlinks.js";
import { HEADING_TARGETS, LINK_CHECK_SOURCES, LINKS_PER_SOURCE, type LinkCheck, type LinkIssue } from "./linkcheck.js";
import { clerkScripts, type ClerkPage } from "./clerkui.js";
import { SEARCH_MAX_LENGTH, SEARCH_TYPES, type SearchHit, type SearchResults, type SearchType } from "./search.js";
import { escapeHtml as esc, documentReference, requestReference, escapeSectionLabel, imageReference, renderMarkdown, safeHref, taskMarkdown, type DocumentSection } from "./markdown.js";
import { KEY_LIFETIMES, MAX_KEY_NAME_LENGTH, type ApiKeySummary } from "./apikeys.js";
import { COMPARISON_BYTES, COMPARISON_LINES, wordChanges, type RevisionLine, type WordPart } from "./revisions.js";
import { changeTypes, releaseNotes, type ReleaseNote } from "./whats-new.js";
import { NEWS_FEED } from "./rss.js";
import type { BrowserSessions } from "./websession.js";
import type { EventService } from "./events.js";
import { PROJECT_SCOPES, SCOPES, type ConnectionList } from "./oauth.js";
import { ACTIVE_REQUEST_STATUSES, byteLength, PROJECT_PAGE_SIZE, type ProjectListQuery, type ProjectQuery, REQUEST_LIMITS, REQUEST_STATUSES, type AgentRequestList, type AgentRequestQuery, type RequestStatus } from "./store.js";
import type { AccountActivity, ActivityHistory, ActivityItem, ActivityQuery, BrainIndex, BrainListing, BrainSummary, DocumentSummary, ImageSummary, ProjectOverview, RequestDetail, RevisionInfo, SearchLocation, WebsiteRequest } from "./store.js";

/** HTML for the read-only website. No JavaScript: everything is server-rendered. */

function contentPolicy(images: string) {
  return `default-src 'none'; style-src 'unsafe-inline'; img-src ${images}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
}

export const SITE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  // Only the visitor's own browser may keep a page, and it must check with us before reusing it
  // (an ETag makes that check cheap). Unlike no-store, this lets back and forward use the browser's page cache.
  "cache-control": "private, no-cache",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  // same-origin, not no-referrer: with no-referrer browsers send "Origin: null" on form posts, which the CSRF check rejects.
  "referrer-policy": "same-origin",
  "content-security-policy": contentPolicy("'self' https: data:"),
};

export function readingHeaders(user: SiteUser) {
  return user.blockExternalImages ? { ...SITE_HEADERS, "content-security-policy": contentPolicy("'self'") } : SITE_HEADERS;
}

const STYLE = `
:root { color-scheme: light dark;
  --bg:#f7f7f5; --fg:#1b1b1a; --muted:#64645f; --card:#fff; --line:#e2e2dc; --soft:#f0f0ec; --accent:#2f5d50; --accent-fg:#fff; --err:#a3322b; --warn-bg:#fbf3dc; --warn-line:#e7d49a;
  --k:#a0365e; --s:#2f6f3e; --n:#9a5b00; --c:#7a7a74; --t:#2a5aa8; --a:#7a4fb0; }
@media (prefers-color-scheme: dark) { :root {
  --bg:#141413; --fg:#ececea; --muted:#a3a39e; --card:#1e1e1d; --line:#33332f; --soft:#262624; --accent:#7cc0aa; --accent-fg:#10201b; --err:#ef8a80; --warn-bg:#3a3220; --warn-line:#6b5a2c;
  --k:#f08bb0; --s:#9fd08a; --n:#f0b86a; --c:#8d8d87; --t:#8fb6f2; --a:#c6a3f0; } }
* { box-sizing:border-box; }
html { -webkit-text-size-adjust:100%; }
/* Allow unbroken names to shrink inside breadcrumbs, activity rows and card grids. */
body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; overflow-wrap:anywhere; }
a { color:var(--accent); }
.top { position:sticky; top:0; z-index:5; background:var(--card); border-bottom:1px solid var(--line); }
.top-in { max-width:920px; margin:0 auto; padding:10px 16px; display:flex; align-items:center; gap:12px; }
.brand { font-weight:700; color:var(--fg); text-decoration:none; margin-right:auto; white-space:nowrap; }
.top form { margin:0; }
.top nav { display:flex; align-items:center; gap:16px; }
.btn { display:inline-block; padding:8px 14px; min-height:40px; border-radius:8px; border:1px solid var(--line); background:transparent; color:var(--fg); font:inherit; font-size:14px; font-weight:600; cursor:pointer; text-decoration:none; }
.btn.primary { background:var(--accent); border-color:var(--accent); color:var(--accent-fg); }
.archive { display:flex; flex-wrap:wrap; gap:6px 12px; align-items:center; margin:16px 0; }
.archive .btn:hover { background:var(--soft); }
.archive span { font-size:14px; color:var(--muted); }
.search { display:flex; gap:8px; margin:16px 0 20px; }
.search input { flex:1; min-width:0; padding:9px 12px; border:1px solid var(--line); border-radius:8px; background:var(--card); color:inherit; font:inherit; }
.pages { display:flex; flex-wrap:wrap; align-items:center; gap:18px; margin:20px 0; }
mark { background:var(--warn-bg); color:var(--fg); box-shadow:inset 0 -2px var(--warn-line); }
.wrap { max-width:920px; margin:0 auto; padding:20px 16px 64px; }
/* When tabbing backwards, leave room for the sticky header and its second row on phones. */
main :where(a, button, input, select, textarea, summary) { scroll-margin-top:112px; }
.crumbs { font-size:14px; color:var(--muted); margin:0 0 12px; display:flex; flex-wrap:wrap; gap:4px 6px; }
.crumbs a { color:var(--muted); }
.account-links { display:flex; flex-wrap:wrap; gap:8px 18px; }
.widen { margin:-8px 0 12px; }
.widen a { display:inline-flex; align-items:center; min-height:40px; }
h1 { font-size:26px; line-height:1.25; margin:0 0 6px; }
h2.section { font-size:18px; margin:32px 0 10px; }
.lead { color:var(--muted); margin:0 0 16px; }
.meta { color:var(--muted); font-size:14px; display:flex; flex-wrap:wrap; gap:4px 14px; margin:0 0 16px; }
.pill { display:inline-block; font-size:12px; font-weight:600; padding:1px 8px; border-radius:999px; border:1px solid var(--line); color:var(--muted); vertical-align:middle; }
.pill.active { color:var(--accent); border-color:var(--accent); }
.list { list-style:none; margin:0; padding:0; display:grid; gap:10px; }
.item { background:var(--card); border:1px solid var(--line); border-radius:12px; }
.item > a, .item > div { display:block; padding:14px 16px; color:inherit; text-decoration:none; }
.item > a:hover { background:var(--soft); border-radius:12px; }
.item .name { font-weight:600; color:var(--accent); }
.item .desc { color:var(--muted); font-size:15px; margin-top:2px; }
.item .meta { margin:6px 0 0; font-size:13px; }
.ref { display:block; font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; background:var(--soft); border:1px solid var(--line); border-radius:8px; padding:8px 10px; user-select:all; -webkit-user-select:all; word-break:break-all; margin:0 0 16px; }
.notice { background:var(--warn-bg); border:1px solid var(--warn-line); border-radius:10px; padding:10px 14px; margin:0 0 16px; font-size:15px; }
.empty { color:var(--muted); background:var(--card); border:1px dashed var(--line); border-radius:12px; padding:20px 16px; }
.request { scroll-margin-top:120px; min-width:0; }
.request:target { border-color:var(--accent); box-shadow:inset 3px 0 var(--accent); }
.request .open-request { display:inline-flex; align-items:center; min-height:40px; font-size:14px; font-weight:600; margin-bottom:-6px; }
.request .result { margin-top:10px; padding:10px 12px; font-size:15px; background:var(--soft); }
.request details.req-details { margin-top:8px; }
.request details.req-details summary { cursor:pointer; font-size:14px; font-weight:600; color:var(--muted); }
.request details.req-details .md { margin-top:8px; padding:12px 14px; font-size:15px; }
.pill.status-done { color:var(--accent); }
.activity { list-style:none; margin:0; padding:0; font-size:14px; }
.activity li { padding:8px 0; border-bottom:1px solid var(--line); display:flex; flex-wrap:wrap; gap:2px 10px; }
.activity time, .activity .who { color:var(--muted); }
details.source { margin:28px 0 0; background:var(--card); border:1px solid var(--line); border-radius:12px; }
details.source summary { cursor:pointer; padding:12px 16px; font-weight:600; font-size:15px; }
details.source pre { margin:0; border-radius:0 0 12px 12px; border:0; border-top:1px solid var(--line); white-space:pre-wrap; }
.history { list-style:none; margin:0; padding:0; font-size:14px; }
.history li { padding:8px 0; border-bottom:1px solid var(--line); }
.history .cur { font-weight:700; }
.history .sum { color:var(--muted); display:block; }
.compare-link { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; margin:28px 0 8px; }
.compare-link h2.section { margin:0; }
.compare-link .btn:hover { background:var(--soft); }
.task-tools { display:flex; flex-wrap:wrap; gap:8px; }
.card { max-width:420px; margin:40px auto 0; background:var(--card); border:1px solid var(--line); border-radius:12px; padding:24px; }
.card:has(.clerk) { max-width:480px; }
.clerk { display:flex; justify-content:center; margin:8px 0 16px; }
.clerk:empty { min-height:120px; }
.clerk[hidden], [hidden] { display:none !important; }
.sr { position:absolute; width:1px; height:1px; clip-path:inset(50%); overflow:hidden; white-space:nowrap; }
.muted { color:var(--muted); font-size:14px; }
.card label { display:block; font-size:14px; font-weight:600; margin:12px 0 4px; }
.card input { width:100%; padding:10px 12px; border:1px solid var(--line); border-radius:8px; background:transparent; color:inherit; font:inherit; font-size:16px; }
.card .btn { width:100%; margin-top:20px; }
.error { color:var(--err); margin:8px 0 0; }
.gallery { list-style:none; margin:0; padding:0; display:grid; gap:10px; grid-template-columns:repeat(auto-fill, minmax(200px, 1fr)); }
.gallery .item > a { padding:0; height:100%; }
.gallery .thumb { display:block; width:100%; aspect-ratio:4/3; object-fit:contain; background:var(--soft); border-radius:12px 12px 0 0; border-bottom:1px solid var(--line); }
.gallery .cap { padding:10px 12px; }
.gallery .desc { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; font-size:14px; }
.figure { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:12px; margin:0 0 16px; text-align:center; }
.figure img { max-width:100%; height:auto; border-radius:6px; background:var(--soft); }
#image-markdown { width:100%; margin-top:6px; color:inherit; field-sizing:content; resize:vertical; }
.md a.brain-image { display:inline-block; }
.navlink { font-size:14px; font-weight:600; color:var(--muted); text-decoration:none; white-space:nowrap; }
.navlink:hover, .navlink[aria-current] { color:var(--accent); text-decoration:underline; text-underline-offset:4px; }
.panel { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px; margin:0 0 16px; }
.panel h2 { font-size:18px; margin:0 0 4px; }
.panel label.field { display:block; font-size:14px; font-weight:600; margin:14px 0 4px; }
.panel input[type=text] { width:100%; padding:10px 12px; border:1px solid var(--line); border-radius:8px; background:transparent; color:inherit; font:inherit; font-size:16px; }
.panel fieldset { border:0; padding:0; margin:14px 0 0; }
.panel legend { font-size:14px; font-weight:600; padding:0; margin:0 0 4px; }
.choice { display:flex; align-items:flex-start; gap:8px; padding:4px 0; font-size:15px; }
.choice input { margin-top:5px; }
.projects-pick { max-height:220px; overflow:auto; border:1px solid var(--line); border-radius:8px; padding:6px 10px; margin-top:6px; }
.panel .btn.primary { margin-top:16px; }
.btn.danger { color:var(--err); border-color:var(--err); }
.secret { font-size:14px; }
pre.example { white-space:pre-wrap; word-break:break-all; font-size:12.5px; margin:0 0 16px; }

/* Rendered Markdown */
.md { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:20px; font-size:16px; }
.md > :first-child { margin-top:0; }
.md > :last-child { margin-bottom:0; }
.md h1, .md h2, .md h3, .md h4, .md h5, .md h6 { line-height:1.3; margin:1.6em 0 .5em; position:relative; scroll-margin-top:64px; }
.md h1 { font-size:1.6em; } .md h2 { font-size:1.35em; padding-bottom:.25em; border-bottom:1px solid var(--line); } .md h3 { font-size:1.15em; } .md h4, .md h5, .md h6 { font-size:1em; }
.md .anchor { position:absolute; left:-0.9em; color:var(--muted); text-decoration:none; opacity:0; padding-right:.2em; }
.md h1:hover .anchor, .md h2:hover .anchor, .md h3:hover .anchor, .md h4:hover .anchor { opacity:1; }
.md p, .md ul, .md ol, .md blockquote, .md .table-wrap, .md .code { margin:0 0 1em; }
.md ul, .md ol { padding-left:1.5em; }
.md li + li { margin-top:.25em; }
.md li > ul, .md li > ol { margin:.25em 0 0; }
.md li:has(> input[type=checkbox]) { list-style:none; margin-left:-1.3em; }
.md input[type=checkbox] { margin:0 .4em 0 0; vertical-align:-1px; }
.md blockquote { padding:.2em 1em; border-left:4px solid var(--line); color:var(--muted); }
.md hr { border:0; border-top:1px solid var(--line); margin:1.6em 0; }
.md .blocked-image { font:normal 14px/1.6 system-ui,sans-serif; color:var(--muted); background:var(--soft); border-radius:5px; padding:3px 6px; overflow-wrap:anywhere; }
.md img { max-width:100%; height:auto; border-radius:6px; }
.md code { font:.875em/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; background:var(--soft); border-radius:5px; padding:.1em .35em; }
.md .code { position:relative; }
.md .code-lang { position:absolute; top:6px; right:10px; font:12px ui-monospace,monospace; color:var(--muted); pointer-events:none; }
.md .code.labelled pre { padding-top:30px; }
pre { background:var(--soft); border:1px solid var(--line); border-radius:10px; padding:14px 16px; overflow-x:auto; -webkit-overflow-scrolling:touch; font:13.5px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; tab-size:2; margin:0; }
.md pre code { background:none; padding:0; font-size:inherit; border-radius:0; }
.table-wrap { overflow-x:auto; -webkit-overflow-scrolling:touch; border:1px solid var(--line); border-radius:10px; }
.md table { border-collapse:collapse; width:100%; font-size:15px; }
.md th, .md td { padding:8px 12px; border-bottom:1px solid var(--line); text-align:left; vertical-align:top; min-width:7em; }
.md tr > :not(:last-child) { border-right:1px solid var(--line); }
.md tbody tr:last-child > * { border-bottom:0; }
.md thead th { background:var(--soft); font-weight:600; }
.hljs-keyword, .hljs-selector-tag, .hljs-built_in, .hljs-doctag, .hljs-meta .hljs-keyword { color:var(--k); }
.hljs-string, .hljs-regexp, .hljs-addition, .hljs-template-tag, .hljs-template-variable { color:var(--s); }
.hljs-number, .hljs-literal, .hljs-symbol, .hljs-bullet, .hljs-variable.constant_ { color:var(--n); }
.hljs-comment, .hljs-quote, .hljs-meta { color:var(--c); font-style:italic; }
.hljs-title, .hljs-section, .hljs-name, .hljs-selector-id, .hljs-selector-class, .hljs-type { color:var(--t); }
.hljs-attr, .hljs-attribute, .hljs-property, .hljs-params, .hljs-variable { color:var(--a); }
.hljs-deletion { color:var(--err); }
.hljs-emphasis { font-style:italic; } .hljs-strong { font-weight:700; }

@media (max-width:600px) {
  body { font-size:16px; }
  h1 { font-size:22px; }
  .wrap { padding:14px 12px 48px; }
  .top-in { padding:8px 12px; gap:10px; flex-wrap:wrap; }
  .top .btn { padding:8px; }
  .md { padding:14px; border-radius:10px; }
  .md .anchor { display:none; }
  pre { font-size:12.5px; padding:12px; }
  .md table { width:max-content; min-width:100%; }
  .md th, .md td { padding:6px 10px; font-size:14px; min-width:5em; max-width:15em; }
}
@media (max-width:480px) {
  .top-in.signed nav { order:1; flex-basis:100%; gap:20px; }
}
`;

export interface SiteUser {
  email: string;
  blockExternalImages?: boolean;
}

function page(title: string, body: string, user?: SiteUser, { styles = "", news = false } = {}): string {
  const header = `<header class="top"><div class="top-in${user ? " signed" : ""}"><a class="brand" href="/">Agent Brain</a>
<nav aria-label="Main">${user ? '<a class="navlink" href="/search">Search</a><a class="navlink" href="/keys">API keys</a>' : ""}
<a class="navlink" href="/whats-new"${news ? ' aria-current="page"' : ""}>What’s new</a></nav>
${user ? '<form method="post" action="/logout"><button class="btn" type="submit">Sign out</button></form>' : news ? '<a class="btn" href="/login">Sign in</a>' : ""}
</div></header>`;
  const feed = `<link rel="alternate" type="application/rss+xml" title="Agent Brain · What’s new" href="${NEWS_FEED}">`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><meta name="referrer" content="same-origin">${FAVICON_LINK}${feed}<title>${esc(title)} · Agent Brain</title><style>${STYLE}${styles}</style></head><body>${header}<main class="wrap">${body}</main></body></html>`;
}

function when(isoString: string, seconds = false): string {
  const d = new Date(isoString);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = seconds ? ":" + String(d.getUTCSeconds()).padStart(2, "0") : "";
  return `<time datetime="${esc(isoString)}">${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm}${ss} UTC</time>`;
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function brainPath(reference: string): string {
  const [project, brain] = reference.slice("agentBrain:".length).split(".");
  return `/brains/${project}/${brain}`;
}

function brainTitle(b: { title: string | null }): string {
  return b.title ?? "Untitled task";
}

function crumbs(parts: { href?: string; label: string }[]): string {
  return `<nav class="crumbs" aria-label="Breadcrumb">${parts
    .map((p) => (p.href ? `<a href="${esc(p.href)}">${esc(p.label)}</a>` : `<span>${esc(p.label)}</span>`))
    .join("<span aria-hidden=\"true\">/</span>")}</nav>`;
}

const FILTER_STYLE = `
.filters { display:flex; flex-wrap:wrap; gap:4px; padding:4px; background:var(--soft); border:1px solid var(--line); border-radius:12px; }
.filters a { flex:auto; text-align:center; font-size:14px; font-weight:600; padding:7px 14px; border-radius:8px; text-decoration:none; color:var(--muted); }
.filters a:hover { color:var(--fg); background:var(--card); }
.filters a[aria-current] { color:var(--accent-fg); background:var(--accent); }
@media (max-width:560px) {
  .filters { width:100%; }
  .filters a { padding:7px 6px; font-size:13px; }
}
`;

const NEWS_STYLE = FILTER_STYLE + `
.news-head { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:16px; margin:16px 0; scroll-margin-top:120px; }
.news-head h1 { margin:0; font-size:32px; letter-spacing:-.035em; }
.news-title { display:flex; flex-wrap:wrap; align-items:baseline; gap:4px 14px; }
.news-title a { font-size:14px; text-underline-offset:3px; padding:6px 0; }
.news-results { display:flex; align-items:baseline; flex-wrap:wrap; gap:4px 16px; margin:0 0 16px; color:var(--muted); font-size:15px; }
.news-results a { font-weight:600; text-underline-offset:3px; }
.edition { display:grid; grid-template-columns:165px minmax(0,1fr); gap:24px; margin-bottom:28px; align-items:start; }
.edition h2 { position:sticky; top:80px; margin:0; padding-top:20px; font-size:16px; font-weight:600; line-height:1.45; }
.edition h2 span { display:block; color:var(--muted); font-weight:400; font-size:14px; }
.notes { background:var(--card); border:1px solid var(--line); border-radius:14px; }
.note { position:relative; padding:20px 24px; scroll-margin-top:112px; }
.note + .note { border-top:1px solid var(--line); }
.note:target { background:color-mix(in srgb,var(--accent) 6%,transparent); box-shadow:inset 3px 0 var(--accent); }
.note:focus-visible, .news-head:focus-visible { outline:2px solid var(--accent); outline-offset:3px; }
.note:first-child { border-radius:13px 13px 0 0; }
.note:last-child { border-bottom-right-radius:13px; border-bottom-left-radius:13px; }
.note header { display:flex; align-items:baseline; gap:6px 10px; flex-wrap:wrap; }
.note h3 { flex:1 1 320px; margin:0; font-size:18px; line-height:1.35; letter-spacing:-.015em; }
.note h3 a { display:flex; align-items:center; justify-content:space-between; gap:10px; color:inherit; text-decoration:none; }
.note h3 a:hover { color:var(--accent); }
.note svg { flex:none; width:16px; height:16px; color:var(--muted); }
.note .kind { --ink:var(--accent); padding:2px 8px; font-size:12px; font-weight:650; line-height:1.5; border-radius:6px; background:color-mix(in srgb,var(--ink) 10%,transparent); color:var(--ink); }
.note[data-type="fixed"] .kind { --ink:var(--a); }
.note[data-type="improved"] .kind { --ink:var(--t); }
.note p { margin:8px 0 0; font-size:15px; line-height:1.6; }
.note .action { display:inline-block; margin-top:8px; font-size:14px; font-weight:600; text-underline-offset:3px; }
.news-end { display:block; width:fit-content; margin-left:auto; font-size:14px; }
@media (max-width:740px) {
  .edition { display:block; }
  .edition h2 { position:static; padding:0; margin-bottom:10px; }
  .edition h2 span { display:inline; font:inherit; color:inherit; }
}
@media (max-width:560px) {
  .news-head { margin:6px 0 16px; }
  .news-head h1 { font-size:27px; }
  .note { padding:16px; }
  .note h3 { font-size:17px; }
  .note p { margin-top:6px; }
}
`;

const releaseDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });

// Each replacement preserves the original indices for highlighting.
function normaliseUpdateText(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase()).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[‐‑–—]/g, "-");
}

function releaseNote(note: ReleaseNote, phrase: string): string {
  const { id, title, text, type, link } = note;
  const action = link ? `<a class="action" href="${esc(link.href)}" rel="noreferrer">${esc(link.label)} <span aria-hidden="true">→</span></a>` : "";
  const show = (s: string) => phrase ? highlightAt(s, normaliseUpdateText(s).indexOf(phrase), phrase.length) : esc(s);
  return `<article id="${esc(id)}" class="note" data-type="${type}" tabindex="-1">
<header><span class="kind">${changeTypes[type]}</span>
<h3><a href="/whats-new#${esc(id)}" title="Link to this update"><span>${show(title)}</span>
<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg></a></h3></header>
<p>${show(text)}</p>${action}</article>`;
}

export function whatsNewPage(user?: SiteUser, type?: string, search?: { query: string; invalid: boolean }): string {
  const selected = type && Object.hasOwn(changeTypes, type) ? type : "";
  const query = search?.query ?? "";
  const phrase = normaliseUpdateText(query);
  const path = (key: string, term = "") => {
    const params = new URLSearchParams();
    if (key) params.set("type", key);
    if (term) params.set("q", term);
    return params.size ? "/whats-new?" + esc(params.toString()) : "/whats-new";
  };
  const filters = Object.entries({ "": "All", ...changeTypes }).map(([key, label]) => {
    return `<a href="${path(key, query)}"${key === selected ? ' aria-current="page"' : ""}>${label}</a>`;
  }).join("");
  const matches = search?.invalid ? [] : releaseNotes.filter((note) => {
    if (selected && note.type !== selected) return false;
    return !phrase || [note.title, note.text].some((field) => normaliseUpdateText(field).includes(phrase));
  });
  const groups = new Map<string, ReleaseNote[]>();
  for (const note of matches) {
    if (!groups.has(note.date)) groups.set(note.date, []);
    groups.get(note.date)!.push(note);
  }
  const count = matches.length;
  const clear = `<a href="${path(selected)}">Clear search</a>`;
  const form = `<form class="search" role="search" aria-label="What’s new" method="get" action="/whats-new">
${selected ? `<input type="hidden" name="type" value="${esc(selected)}">` : ""}
<input type="search" name="q" aria-label="Search updates" placeholder="Search updates" value="${esc(query)}" maxlength="${SEARCH_MAX_LENGTH}"${search?.invalid ? ' aria-invalid="true" aria-describedby="search-error"' : ""}>
<button class="btn primary" type="submit">Search</button></form>`;
  const results = search?.invalid
    ? `<p class="notice" id="search-error" role="alert">Enter one phrase of up to ${SEARCH_MAX_LENGTH} characters. ${clear}</p>`
    : query ? `<div class="news-results"><span role="status">${count ? plural(count, "update") + " found" : "No matching updates"}</span>
${clear}${!count && selected ? `<a href="${path("", query)}">Search all categories</a>` : ""}</div>` : "";
  const editions = [...groups].map(([date, notes]) => `<section class="edition">
<h2><time datetime="${date}">${releaseDate.format(new Date(date))} <span>${date.slice(0, 4)}</span></time></h2>
<div class="notes">${notes.map((note) => releaseNote(note, phrase)).join("")}</div></section>`).join("");
  return page(
    "What’s new",
    `<div class="news-head" id="top" tabindex="-1"><div class="news-title"><h1>What’s new</h1><a href="${NEWS_FEED}" type="application/rss+xml" title="Copy this link into your feed reader">RSS feed</a></div><nav class="filters" aria-label="Filter updates">${filters}</nav></div>
${form}${results}${editions}${count ? '<a class="news-end" href="#top">Back to top ↑</a>' : ""}`,
    user, { styles: NEWS_STYLE, news: true },
  );
}

export function landingPage(mcpUrl: string): string {
  return page(
    "Welcome",
    `<div class="card"><h1>Agent Brain</h1><p class="lead">Shared Markdown context for AI agents. Connect your agent to the MCP server at</p><code class="ref">${esc(mcpUrl)}</code><a class="btn primary" href="/login">Sign in to browse your brains</a></div>`,
  );
}

export function loginPage(opts: { next: string; error?: string; email?: string; clerk?: ClerkPage; signedOut?: boolean }): string {
  if (opts.clerk) {
    return page(
      "Sign in",
      `<div class="card"><h1>Sign in</h1><p class="lead">Browse your projects, tasks and documents. The website is read-only.</p>
${opts.error ? `<p class="error" role="alert">${esc(opts.error)}</p>` : ""}
<p class="error" id="clerk-status" role="alert" hidden></p>
<div id="clerk-mount" class="clerk"></div>
<form method="post" action="/login" id="login">
<input type="hidden" name="next" value="${esc(opts.next)}">
<input type="hidden" name="clerk_token" value="">
<p class="muted" hidden>Signing in as <strong id="clerk-who"></strong>…</p>
</form>
<p class="muted">Accounts are by invitation. Ask the person who runs this Agent Brain to add you.</p>
${clerkScripts(opts.clerk, { mode: "login", form: "login", signOut: opts.signedOut })}</div>`,
    );
  }
  return page(
    "Sign in",
    `<div class="card"><h1>Sign in</h1><p class="lead">Browse your projects, tasks and documents. The website is read-only.</p>
<form method="post" action="/login">
<input type="hidden" name="next" value="${esc(opts.next)}">
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="username" autocapitalize="none" required value="${esc(opts.email ?? "")}">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
${opts.error ? `<p class="error" role="alert">${esc(opts.error)}</p>` : ""}
<button class="btn primary" type="submit">Sign in</button>
</form></div>`,
  );
}

export function messagePage(title: string, message: string, user?: SiteUser, back = { href: "/", label: "Back to projects" }): string {
  return page(title, `<h1>${esc(title)}</h1><p class="lead">${esc(message)}</p><p><a href="${esc(back.href)}">${esc(back.label)}</a></p>`, user);
}

const LIST_STYLE = FILTER_STYLE + `
.account-links { gap:4px 14px; }
@media (max-width:560px) { .account-links { gap:0 12px; font-size:14px; } }
.account-links a { display:inline-flex; align-items:center; min-height:40px; }
.filters { margin-bottom:16px; }
.filters a { display:flex; min-height:40px; align-items:center; justify-content:center; }
.pages { margin:10px 0; gap:6px 16px; }
.pages span { margin-inline-end:auto; color:var(--muted); font-size:14px; }
.pages a { display:inline-flex; align-items:center; min-height:40px; }`;

function listControls(
  path: string, label: "Project" | "Task", query: ProjectListQuery | ProjectQuery,
  filters: [string, string][], count: number, total: number,
) {
  const { status, page: number } = query;
  const href = (filter: string, n = 1) => {
    const params = new URLSearchParams();
    if (filter !== "all") params.set("status", filter);
    if (n > 1) params.set("page", String(n));
    return esc(params.size ? path + "?" + params : path);
  };
  const links = filters.map(([filter, text]) =>
    `<a href="${href(filter)}"${filter === status ? ' aria-current="page"' : ""}>${text}</a>`
  ).join("");
  const tabs = `<nav class="filters" aria-label="${label} status">${links}</nav>`;
  const start = (number - 1) * PROJECT_PAGE_SIZE + 1;
  const end = start + count - 1;
  const range = start === end ? String(start) : `${start}–${end}`;
  const pages = count && total > PROJECT_PAGE_SIZE ? `<nav class="pages" aria-label="${label} pages">
<span>${range} of ${total}</span>
${number > 1 ? `<a rel="prev" href="${href(status, number - 1)}">Previous</a>` : ""}
${end < total ? `<a rel="next" href="${href(status, number + 1)}">Next</a>` : ""}</nav>` : "";
  return { tabs, pages, first: href(status) };
}

export function projectsPage(user: SiteUser, projects: ProjectOverview[], total: number, query: ProjectListQuery): string {
  const { tabs, pages, first } = listControls("/", "Project", query,
    [["all", "All"], ["active", "With active tasks"], ["inactive", "No active tasks"]], projects.length, total);
  const empty = query.page > 1 ? `No projects on this page. <a href="${first}">First page</a>`
    : query.status === "active" ? "No projects with active tasks."
    : query.status === "inactive" ? "No projects match this filter."
    : "No projects yet. Ask an agent to create a brain and it will appear here.";
  const items = projects.length
    ? `<ul class="list">${projects
        .map(
          (p) => `<li class="item"><a href="/projects/${esc(p.token)}"><div class="name"><bdi>${esc(p.name)}</bdi></div><div class="meta"><span>${plural(p.activeBrains, "active task")}</span>${
            p.closedBrains ? `<span>${p.closedBrains} closed</span>` : ""
          }<span>Last activity ${when(p.lastActivityAt)}</span></div></a></li>`,
        )
        .join("")}</ul>`
    : `<p class="empty">${empty}</p>`;
  return page("Projects", `<h1>Projects</h1><p class="lead">Signed in as ${esc(user.email)}. Only agents can change your tasks.</p>
<nav class="account-links" aria-label="Account"><a href="/activity">Recent activity</a><a href="/requests">Agent requests</a><a href="/connections">Connected agents</a><a href="/sessions">Browser sessions</a><a href="/image-settings">External images</a></nav>
${searchForm("")}${tabs}${pages}${items}${pages}`, user, { styles: LIST_STYLE });
}

function searchFilter(location?: SearchLocation) {
  if (!location) return undefined;
  return location.task
    ? { name: "reference", value: location.task.reference, label: "Search this task" }
    : { name: "project", value: location.project.token, label: "Search this project" };
}

function searchUrl(query: string, location?: SearchLocation, type: SearchType = "work", number?: number): string {
  const filter = searchFilter(location);
  const args: string[] = [];
  if (query) args.push("q=" + encodeURIComponent(query));
  if (number) args.push("page=" + number);
  if (type !== "work") args.push("type=" + type);
  if (filter) args.push(filter.name + "=" + encodeURIComponent(filter.value));
  return "/search" + (args.length ? "?" + args.join("&") : "");
}

function searchForm(query: string, location?: SearchLocation, type: SearchType = "work"): string {
  const filter = searchFilter(location);
  const label = type === "images" ? "Search images" : type === "requests" ? "Search agent requests" : filter?.label;
  return `<form class="search" role="search" method="get" action="/search">
${filter ? `<input type="hidden" name="${filter.name}" value="${esc(filter.value)}">` : ""}
${type !== "work" ? `<input type="hidden" name="type" value="${type}">` : ""}
<input type="search" name="q" aria-label="${label ?? "Search projects, tasks and documents"}" placeholder="${label ?? "Search your work"}" value="${esc(query)}" maxlength="${SEARCH_MAX_LENGTH}" required>
<button class="btn primary" type="submit">Search</button></form>`;
}

/** Match SQLite's ASCII case folding. Escape each part before adding highlighting. */
function highlight(text: string, query: string): string {
  const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return highlightAt(text, fold(text).indexOf(fold(query)), query.length);
}

function highlightAt(text: string, start: number, length: number): string {
  if (start === -1) return esc(text);
  const end = start + length;
  return `${esc(text.slice(0, start))}<mark>${esc(text.slice(start, end))}</mark>${esc(text.slice(end))}`;
}

const ITEM_ACTION_STYLE = `
.item > .item-action { border-top:1px solid var(--line); padding:0 16px; font-size:14px; color:var(--muted); }
.item-action a { display:inline-block; padding:10px 0; font-weight:600; }
`;

function directRequestLink(base: string, id: string, title: string, location: string, field?: SearchHit["match"]["field"]): string {
  const section = field === "details" || field === "result" ? field : "";
  const label = "Open " + (section || "request");
  const url = base + "/requests/" + id + (section ? "#" + section : "");
  return `<div class="item-action"><a href="${esc(url)}" aria-label="${label} · ${esc(title)} · ${esc(location)}">${label}</a></div>`;
}

function searchItem(hit: SearchHit, query: string): string {
  const { projectId, projectName, brainId, documentId, documentTitle, excerpt, item } = hit;
  const task = brainTitle({ title: hit.brainTitle });
  const kind = item?.kind === "image" ? "Image" : item ? "Request" : documentId ? "Document" : brainId ? "Task" : "Project";
  const title = item?.title ?? documentTitle ?? (brainId ? task : projectName);
  const path = brainId ? `/brains/${projectId}/${brainId}` : `/projects/${projectId}`;
  const href = item?.kind === "image" ? `${path}/images/${item.id}`
    : item ? `${path}#request-${item.id}` : documentId ? `${path}/documents/${documentId}` : path;
  const location = item || documentId ? `${projectName} / ${task}` : brainId ? projectName : "";
  const { match } = hit;
  const action = match.field === "markdown"
    ? `<div class="item-action"><a href="${esc(href)}?revision=${match.revision}&amp;match=${match.offset}.${byteLength(query)}#source-match" aria-label="Open match in source for ${esc(title)}">Open match in source</a> · Revision ${match.revision}</div>`
    : item?.kind === "request" ? directRequestLink(path, item.id, title, location, match.field) : "";
  return `<li class="item"><a href="${esc(href)}">
<div class="name"><bdi>${highlight(title, query)}</bdi> <span class="pill">${kind}</span></div>
${item?.kind === "request" ? `<div class="meta"><span>For <bdi>${highlight(item.recipient, query)}</bdi></span>${requestStatus(item.status)}</div>` : ""}
${excerpt ? `<div class="desc">${highlight(excerpt, query)}</div>` : ""}
${location ? `<div class="meta">${esc(location)}</div>` : ""}
</a>${action}</li>`;
}

export function searchPage(user: SiteUser, options: {
  query: string; number: number; results?: SearchResults; location?: SearchLocation; type: SearchType;
}): string {
  const { query, number, results, location, type } = options;
  const long = query.length > SEARCH_MAX_LENGTH;
  const phrase = long ? "" : query;
  const trail = [{ href: "/", label: "Projects" }];
  if (location) trail.push({ href: "/projects/" + location.project.token, label: location.project.name });
  if (location?.task) trail.push({ href: brainPath(location.task.reference), label: brainTitle(location.task) });
  const title = searchFilter(location)?.label ?? "Search";
  const labels = { work: "Tasks &amp; docs", images: "Images", requests: "Agent requests" };
  const tabs = SEARCH_TYPES.map(value =>
    `<a href="${esc(searchUrl(phrase, location, value))}"${value === type ? ' aria-current="page"' : ""}>${labels[value]}</a>`
  ).join("");
  const hint = type === "images" ? "Find images by title or description."
    : type === "requests" ? "Find requests by title, recipient, details or result, including completed requests."
    : location?.task ? "Find text in this task’s details and current documents."
    : location ? "Find active tasks and current documents in this project."
    : "Find a project, active task or document. Enter a phrase or paste a brain reference.";
  let body = `${crumbs([...trail, { label: "Search" }])}<h1>${title}</h1>
<p class="lead">${hint}</p>
<nav class="filters" aria-label="Search category">${tabs}</nav>
${searchForm(phrase, location, type)}`;
  if (long) body += `<p class="notice" role="alert">Use up to ${SEARCH_MAX_LENGTH} characters.</p>`;
  if (location) {
    body += `<nav class="account-links widen" aria-label="Widen search">
${location.task ? `<a href="${esc(searchUrl(phrase, { project: location.project }, type))}">Search this project</a>` : ""}
<a href="${esc(searchUrl(phrase, undefined, type))}">Search all projects</a></nav>`;
  }
  if (results) {
    body += results.hits.length
      ? `<ul class="list">${results.hits.map((hit) => searchItem(hit, query)).join("")}</ul>`
      : `<p class="empty">No matches${number > 1 ? " on this page" : ""}. Try a shorter phrase or a different category.</p>`;
    if (number > 1 || results.hasMore) {
      const link = (n: number, label: string) => `<a href="${esc(searchUrl(query, location, type, n))}">${label}</a>`;
      body += `<nav class="pages" aria-label="Search results">${number > 1 ? link(number - 1, "Previous") : ""}<span>Page ${number}</span>${results.hasMore ? link(number + 1, "Next") : ""}</nav>`;
    }
  }
  // HTML cannot represent an embedded zero. Substitute only after highlighting.
  return page(title, body.replaceAll("\0", "\uFFFD"), user, { styles: FILTER_STYLE + ITEM_ACTION_STYLE });
}

export function projectPage(user: SiteUser, project: ProjectOverview, brains: BrainListing[], query: ProjectQuery): string {
  const { status, page: number } = query;
  const path = "/projects/" + project.token;
  const total = status === "active" ? project.activeBrains : status === "closed" ? project.closedBrains : project.activeBrains + project.closedBrains;
  const { tabs, pages, first } = listControls(path, "Task", query,
    [["all", "All"], ["active", "Active"], ["closed", "Closed"]], brains.length, total);
  const empty = number > 1 ? `No tasks on this page. <a href="${first}">First page</a>`
    : status === "all" ? "This project has no tasks yet." : `No ${status} tasks in this project.`;
  const items = brains.length
    ? `<ul class="list">${brains
        .map((b) => {
          const active = b.status === "active";
          const meta = active
            ? `<span>${plural(b.documents, "document")}</span><span>${size(b.bytes)}</span><span>Updated ${when(b.updatedAt)}</span>`
            : `<span>Closed ${b.closedAt ? when(b.closedAt) : ""}</span>`;
          const label = active ? brainTitle(b) : "Task · " + b.reference.slice(-8);
          const inner = `<div class="name"><bdi>${esc(label)}</bdi> <span class="pill${active ? " active" : ""}">${active ? "active" : "closed"}</span></div>${
            b.description ? `<div class="desc">${esc(b.description)}</div>` : ""
          }<div class="meta">${meta}</div>`;
          return `<li class="item"><a href="${esc(brainPath(b.reference))}">${inner}</a></li>`;
        })
        .join("")}</ul>`
    : `<p class="empty">${empty}</p>`;
  return page(
    project.name,
    `${crumbs([{ href: "/", label: "Projects" }, { label: project.name }])}<h1>${esc(project.name)}</h1>
<div class="meta"><span>${plural(project.activeBrains, "active task")}</span>${project.closedBrains ? `<span>${project.closedBrains} closed</span>` : ""}<span>Created ${when(project.createdAt)}</span></div>
${searchForm("", { project })}
<nav class="account-links" aria-label="Project"><a href="${esc(path)}/activity">Project activity</a><a href="${esc(path)}/requests">Project requests</a></nav>
<h2 class="section">Tasks</h2>
${tabs}
${pages}${items}${pages}`,
    user,
    { styles: LIST_STYLE },
  );
}

const EVENT_LABELS: Record<string, string> = {
  "brain.created": "Created the task",
  "brain.updated": "Updated the task details",
  "document.created": "Created",
  "document.updated": "Updated",
  "document.renamed": "Renamed",
  "document.deleted": "Deleted a document",
  "image.created": "Added image",
  "image.updated": "Updated image details",
  "image.deleted": "Deleted an image",
  "request.created": "Asked",
  "request.updated": "Updated request",
};

const STATUS_LABELS: Record<string, string> = { open: "open", accepted: "in progress", done: "done", declined: "declined", cancelled: "cancelled" };

function requestStatus(status: RequestStatus): string {
  const active = ACTIVE_REQUEST_STATUSES.includes(status);
  return `<span class="pill status-${esc(status)}${active ? " active" : ""}">${esc(STATUS_LABELS[status] ?? status)}</span>`;
}

const REQUEST_STYLE = `
.request-filter { display:flex; flex-wrap:wrap; gap:12px; align-items:end; margin:16px 0; }
.request-filter label { flex:1 1 210px; min-width:0; font-weight:600; font-size:14px; }
.request-filter input[type=text], .request-filter select { display:block; width:100%; margin-top:4px; padding:8px 10px; height:42px; border-radius:8px; border:1px solid var(--line); background:var(--card); color:inherit; font:normal 16px system-ui,sans-serif; }
.request-filter .choice { flex:0 0 auto; min-height:42px; align-items:center; cursor:pointer; }
.request-filter .choice input { margin:0; }
.request-filter .btn { min-height:42px; }
.request-filter .actions { display:flex; gap:12px; flex-wrap:wrap; align-items:center; }
.request-filter a { font-size:14px; padding-block:9px; }
.request-list .name { display:flex; align-items:baseline; flex-wrap:wrap; gap:4px 12px; }
.request-list .pill { margin-left:auto; }
.request-list .meta { font-size:14px; }
.request-list .meta span:nth-child(2) { margin-left:auto; }
@media (max-width:560px) {
  .request-filter label { flex-basis:100%; }
  .request-list .meta span:nth-child(2) { margin-left:0; }
}
`;

export function agentRequestsPage(
  user: SiteUser, query: AgentRequestQuery, list?: AgentRequestList, project?: BrainSummary["project"],
): string {
  const path = project ? "/projects/" + project.token : "";
  const title = project ? "Project requests" : "Agent requests";
  const trail = project ? [{ href: path, label: project.name }] : [];
  const form = esc(path + "/requests");
  const { to, status, oldest, before, after } = query;
  const labels = REQUEST_STATUSES.map((key) => {
    const label = STATUS_LABELS[key]!;
    return [key, label[0]!.toUpperCase() + label.slice(1)];
  });
  const options = [["", "Open or in progress"], ...labels, ["all", "All statuses"]]
    .map(([key, label]) => `<option value="${key}"${key === (status ?? "") ? " selected" : ""}>${label}</option>`).join("");
  const link = (base: string, label: string, direction?: "after" | "before", cursor?: number) => {
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (to) params.set("to", to);
    if (oldest) params.set("order", "oldest");
    if (direction && cursor) params.set(direction, String(cursor));
    return `<a href="${base}${params.size ? "?" + esc(params.toString()) : ""}">${label}</a>`;
  };
  const rows = list?.items.map((r) => {
    const base = `/brains/${r.projectId}/${r.brainId}`;
    const href = `${base}#request-${r.id}`;
    const task = r.brainTitle ?? "Untitled task";
    const delay = r.updatedAt - r.createdAt;
    const update = r.revision === 1 ? "" : delay >= 0 && delay < 60_000
      ? "<span>Updated within a minute</span>" : `<span>Updated ${when(new Date(r.updatedAt).toISOString())}</span>`;
    return `<li class="item"><a href="${esc(href)}">
<div class="name"><bdi>${esc(r.title)}</bdi> ${requestStatus(r.status)}</div>
<div class="desc">${project ? "" : `<bdi>${esc(r.projectName)}</bdi> · `}<bdi>${esc(task)}</bdi></div>
<div class="meta"><span>For <strong><bdi>${esc(r.recipient)}</bdi></strong></span>
<span>Asked ${when(new Date(r.createdAt).toISOString())}</span>${update}</div>
</a>${directRequestLink(base, r.id, r.title, r.projectName + " / " + task)}</li>`;
  }).join("");
  const empty = before || after ? "No requests left on this page." : to || status ? "No matching requests." : "No outstanding requests.";
  const results = !list ? `<p class="notice" role="alert">Check the status, order and page link. Agent names can be up to ${REQUEST_LIMITS.to} characters. <a href="${form}">Start again</a></p>`
    : rows ? `<ul class="list request-list">${rows}</ul>` : `<p class="empty">${empty}</p>`;
  const newer = list?.newer && link(form, "Newer requests", "after", list.newer);
  const older = list?.older && link(form, "Older requests", "before", list.older);
  const start = oldest ? "Oldest requests" : "Newest requests";
  const links = [
    (before || after) && link(form, start),
    oldest ? older : newer,
    oldest ? newer : older,
  ].filter(Boolean).join("");
  return page(project ? title + " · " + project.name : title, `${crumbs([{ href: "/", label: "Projects" }, ...trail, { label: title }])}
<h1>${title}</h1>
<p class="lead">Choose a title to see the request on its task. Choose <strong>Open request</strong> to read it on its own.</p>
${project ? `<nav class="account-links widen" aria-label="Widen requests">${link("/requests", "Requests across all projects")}</nav>` : ""}
<form class="request-filter" method="get" action="${form}">
<label>Status<select name="status">${options}</select></label>
<label>Recipient<input type="text" name="to" placeholder="Exact agent name" maxlength="${REQUEST_LIMITS.to}" value="${esc(to ?? "")}"></label>
<label class="choice"><input type="checkbox" name="order" value="oldest"${oldest ? " checked" : ""}>Oldest first</label>
<div class="actions"><button class="btn primary" type="submit">Apply filters</button>
${to || status || oldest ? `<a href="${form}">Reset filters</a>` : ""}</div>
</form>
${rows ? `<p class="muted">${start} first. Editing a request keeps its place in the list.</p>` : ""}
${results}${links ? `<nav class="pages" aria-label="Request pages">${links}</nav>` : ""}`, user, { styles: REQUEST_STYLE + ITEM_ACTION_STYLE });
}

/** A short plain-text field that may be a URL: link it only when it is a safe http(s) link. */
function maybeLink(text: string): string {
  const href = /^https?:\/\/\S+$/.test(text.trim()) ? safeHref(text.trim()) : null;
  return href ? `<a href="${esc(href)}" rel="noopener noreferrer">${esc(text.trim())}</a>` : esc(text);
}

function requestMeta(r: RequestDetail | WebsiteRequest): string {
  return `<div class="meta"><span>For <strong><bdi>${esc(r.to)}</bdi></strong></span><span>Revision ${r.revision}</span>
<span>Asked by <bdi>${esc(r.createdBy.clientName ?? "Unnamed client")}</bdi> ${when(r.createdAt)}</span>${
    r.revision > 1 ? `<span>Updated by <bdi>${esc(r.updatedBy.clientName ?? "Unnamed client")}</bdi> ${when(r.updatedAt)}</span>` : ""
  }</div>${r.deliverTo ? `<div class="desc">Deliver to: ${maybeLink(r.deliverTo)}</div>` : ""}`;
}

function requestsSection(requests: WebsiteRequest[], base: string, user: SiteUser): string {
  if (!requests.length) return "";
  const options = taskMarkdown(base, user.blockExternalImages);
  const items = requests.map((r) => {
    const label = r.details === null && r.hasResult ? "Open request and result" : "Open request";
    const link = `<a class="open-request" href="${esc(base + "/requests/" + r.id)}" aria-label="${label} · ${esc(r.title)}">${label}</a>`;
    return `<li class="item request" id="request-${esc(r.id)}" tabindex="-1"><div>
<div class="name"><bdi>${esc(r.title)}</bdi> ${requestStatus(r.status)}</div>
${requestMeta(r)}
${r.result ? `<div class="result md">${renderMarkdown(r.result, options)}</div>` : ""}
${r.details ? `<details class="req-details"><summary>Details</summary><div class="md">${renderMarkdown(r.details, options)}</div></details>` : ""}
${link}</div></li>`;
  }).join("");
  return `<h2 class="section">Requests</h2><p class="muted">Work one agent asked another to do. Agents only act on these when their user has told them to.</p><ul class="list">${items}</ul>`;
}

const LINK_ISSUES: Record<LinkIssue, string> = {
  missing_document: "Document unavailable", missing_image: "Image unavailable",
  missing_request: "Request unavailable", missing_revision: "Revision unavailable",
  missing_heading: "Heading unavailable", no_result: "No result yet", unchecked_heading: "Check heading manually",
};

const LINK_CHECK_STYLE = `
.link-check .name { font-size:17px; line-height:1.4; margin:0; }
.link-check .name a { text-underline-offset:3px; }
.link-check ul { list-style:none; margin:8px 0 0; padding:0; font-size:14px; }
.link-check ul li { padding:10px 0; border-top:1px solid var(--line); }
.link-check ul li:last-child { padding-bottom:0; }
.link-check code { display:block; font-size:13px; margin-top:3px; }
.link-check .warn { color:var(--err); }
.link-check .meta { margin:4px 0; }
.link-check .notice { margin:10px 0 0; }
`;

export function linkCheckPage(user: SiteUser, brain: BrainSummary, check: LinkCheck, cursor: string): string {
  const base = brainPath(brain.reference);
  const url = base + "/links";
  const paged = check.page > 1 || check.hasMore;
  const pageLink = (n: number, label: string) =>
    `<a href="${esc(url + "?page=" + n + "&cursor=" + cursor)}">${label}</a>`;
  const headingLimit = check.reports.some(row => row.findings.some(f => f.issue === "unchecked_heading"));
  const rows = check.reports.map(({ id, field, title, revision, skipped, findings }) => {
    const href = field === "document" ? `${base}/documents/${id}?revision=${revision}` : `${base}/requests/${id}#${field}`;
    const kind = field === "document" ? "Document" : "Request " + field;
    const warning = skipped === "oversized" ? `Over ${LINK_SOURCE_BYTES / 1024} KiB. Open this source to check its links.`
      : skipped === "limit" ? `Only the first ${LINKS_PER_SOURCE} distinct destinations were checked. Open this source to review the rest.` : "";
    const items = findings.map(({ count, issue, destination }) => {
      const problem = issue !== "no_result" && issue !== "unchecked_heading";
      return `<li><strong${problem ? ' class="warn"' : ""}>${LINK_ISSUES[issue]}</strong>${count > 1 ? " · " + plural(count, "occurrence") : ""}
<code dir="ltr">${esc(destination)}</code></li>`;
    }).join("");
    return `<li class="item"><div><h2 class="name"><a href="${esc(href)}" aria-label="${esc(title + " · " + kind + " · Revision " + revision)}"><bdi>${esc(title)}</bdi></a></h2>
<div class="meta"><span>${kind}</span><span>Revision ${revision}</span></div>
${warning ? `<p class="notice">${warning}</p>` : ""}${items ? `<ul>${items}</ul>` : ""}</div></li>`;
  }).join("");
  const summary = rows ? `<ul class="list link-check">${rows}</ul>`
    : `<p class="empty">${check.checked ? "No problems found" : "No task links found"}${paged ? " on this page" : ""}.</p>`;
  return page("Check task links", `${crumbs([{ href: "/", label: "Projects" }, { href: "/projects/" + brain.project.token, label: brain.project.name },
    { href: base, label: brainTitle(brain) }, { label: "Check links" }])}
<h1>Check task links</h1>
<p class="lead">Links in current documents and requests on this task. Outside addresses are skipped.</p>
<div class="meta"><span>${plural(check.checked, "link")} checked${paged ? " on this page" : ""}</span>${rows ? `<span>${plural(check.reports.length, "source")} to review</span>` : ""}</div>
${rows ? "<p>Open a title to review the source. A request without a result may still be waiting for an answer.</p>" : ""}
${headingLimit ? `<p class="notice">This page checks headings in up to ${HEADING_TARGETS} drafts of at most ${LINK_SOURCE_BYTES / 1024} KiB each. Check the marked headings manually.</p>` : ""}
${summary}
${paged ? `<p class="muted">Each page checks up to ${LINK_CHECK_SOURCES} possible sources. Continue even if a page has no findings.</p>
<nav class="pages" aria-label="Link check pages">
${check.page > 1 ? pageLink(check.page - 1, "Previous page") : ""}<span>Page ${check.page}</span>
${check.hasMore ? pageLink(check.page + 1, "Next page") : ""}</nav>` : ""}
<p><a href="${esc(base)}">Back to task</a></p>`, user, { styles: LINK_CHECK_STYLE });
}

export function backlinksPage(user: SiteUser, brain: BrainSummary, links: Backlinks): string {
  const base = brainPath(brain.reference);
  const item = `${base}/${links.collection}/${links.id}`;
  const kind = { documents: "document", images: "image", requests: "request" }[links.collection];
  const title = `Where this ${kind} is linked`;
  const rows = links.sources.map(({ field, id, revision, title, count }) => {
    const href = field === "document" ? `${base}/documents/${id}?revision=${revision}` : `${base}/requests/${id}#${field}`;
    const label = field === "document" ? "Document · Revision " + revision : "Request " + field;
    const total = count === null ? "Too large to check" : plural(count, "link");
    return `<li class="item"><a href="${esc(href)}"><div class="name"><bdi>${esc(title)}</bdi></div>
<div class="meta"><span>${label}</span><span>${total}</span></div></a></li>`;
  }).join("");
  const paged = links.page > 1 || links.hasMore;
  const pageLink = (n: number, label: string) => `<a href="${esc(item)}/links${n > 1 ? "?page=" + n : ""}">${label}</a>`;
  return page(title, `${crumbs([{ href: "/", label: "Projects" }, { href: "/projects/" + brain.project.token, label: brain.project.name },
    { href: base, label: brainTitle(brain) }, { label: "Links" }])}
<h1>${title}</h1>
<p><a href="${esc(item)}">Back to <bdi>${esc(links.title)}</bdi></a></p>
<p class="lead">Current documents and requests on this task, newest first.${kind === "document" ? " Includes links to earlier revisions." : ""}</p>
${links.sources.some(s => s.count === null) ? `<p class="notice">Some sources exceed ${LINK_SOURCE_BYTES / 1024} KiB. Open them to check their links.</p>` : ""}
${rows ? `<ul class="list">${rows}</ul>` : `<p class="empty">No links found${paged ? " on this page" : ""}.</p>`}
${paged ? `<p class="lead">Each page checks a group of possible sources. Plain text and code samples can leave a page empty.</p>
<nav class="pages" aria-label="Link pages">
${links.page > 1 ? pageLink(links.page - 1, "Previous page") : ""}<span>Page ${links.page}</span>
${links.hasMore ? pageLink(links.page + 1, "Next page") : ""}</nav>` : ""}`, user);
}

const LINK_STYLE = `
.link-tools { display:flex; flex-wrap:wrap; gap:4px 20px; align-items:baseline; margin:0 0 16px; }
.link-tools a { font-size:15px; padding:6px 0; }
.doc-links[open] { width:100%; }
.doc-links summary { width:fit-content; cursor:pointer; font-size:15px; font-weight:600; color:var(--accent); padding:6px 0; }
.doc-links p { margin:4px 0 12px; color:var(--muted); font-size:14px; }
.doc-links div { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr)); gap:10px 16px; }
.doc-links label { font-weight:600; font-size:14px; min-width:0; }
.doc-links .ref { width:100%; margin:4px 0 0; color:var(--fg); resize:vertical; }
.doc-links :focus-visible { outline:2px solid var(--accent); outline-offset:3px; }
`;

export function requestPage(user: SiteUser, brain: BrainSummary, r: RequestDetail): string {
  const base = brainPath(brain.reference);
  const options = taskMarkdown(base, user.blockExternalImages);
  const card = base + "#request-" + r.id;
  return page(
    r.title,
    `${crumbs([{ href: "/", label: "Projects" }, { href: "/projects/" + brain.project.token, label: brain.project.name },
      { href: base, label: brainTitle(brain) }, { label: "Request" }])}
<h1><bdi>${esc(r.title)}</bdi> ${requestStatus(r.status)}</h1>
${requestMeta(r)}
<div class="link-tools">
<details class="doc-links">
<summary>Link to this request</summary>
<p>Copy a Markdown link into a document or another request on this task. It always opens the current version.</p>
<div>
<label>Request<textarea class="ref" readonly rows="3">${esc(requestReference(r.id, r.title))}</textarea></label>
${r.result ? `<label>Result<textarea class="ref" readonly rows="3">${esc(requestReference(r.id, r.title, true))}</textarea></label>` : ""}
</div>
</details>
<a href="${esc(base)}/requests/${esc(r.id)}/links">Where this request is linked</a>
</div>
<h2 class="section" id="details" tabindex="-1">Details</h2>
${r.details ? `<div class="md">${renderMarkdown(r.details, options)}</div>` : '<p class="empty">No details supplied.</p>'}
${r.result
  ? `<h2 class="section" id="result" tabindex="-1">Result</h2><div class="md">${renderMarkdown(r.result, options)}</div>`
  : '<p class="empty" id="result" tabindex="-1">No result recorded.</p>'}
<nav class="pages" aria-label="Task"><a href="${esc(card)}">Back to this request on the task</a></nav>`,
    user,
    { styles: LINK_STYLE + `
#details, #result { scroll-margin-top:112px; }
#details:focus-visible, #result:focus-visible { outline:2px solid var(--accent); outline-offset:3px; }
#result.empty:not(:target) { display:none; }
` },
  );
}

function dimensions(i: ImageSummary): string {
  return i.width && i.height ? `${i.width} × ${i.height}` : "";
}

function imageType(mimeType: string): string {
  return mimeType.replace(/^image\//, "").toUpperCase();
}

export function closedBrainPage(user: SiteUser, brain: BrainSummary & { closedAt: string | null }): string {
  return page(
    brainTitle(brain),
    `${crumbs([{ href: "/", label: "Projects" }, { href: `/projects/${brain.project.token}`, label: brain.project.name }, { label: brainTitle(brain) }])}
<h1>${esc(brainTitle(brain))} <span class="pill">closed</span></h1>
<code class="ref">${esc(brain.reference)}</code>
<p class="notice">This task was closed${brain.closedAt ? ` on ${when(brain.closedAt)}` : ""}. Closing deletes a brain's documents, so there is nothing left to show.</p>`,
    user,
  );
}

function activityTitle(base: string, e: ActivityItem): string {
  const label = esc(EVENT_LABELS[e.type] ?? e.type);
  if (e.documentId && e.revision && e.type !== "document.deleted") {
    if (!e.documentTitle) return `${label} a document · Revision ${e.revision} is no longer available`;
    const url = `${base}/documents/${e.documentId}?revision=${e.revision}`;
    return `${label} <a href="${esc(url)}"><bdi>${esc(e.documentTitle)}</bdi> (revision ${e.revision})</a>`;
  }
  if (e.imageId && e.imageTitle) {
    return `${label} <a href="${esc(`${base}/images/${e.imageId}`)}"><bdi>${esc(e.imageTitle)}</bdi></a>`;
  }
  if (e.requestId && e.requestTitle && e.requestTo) {
    const href = esc(`${base}#request-${e.requestId}`);
    const created = e.type === "request.created";
    const revision = e.revision ? ` · Revision ${e.revision}` : "";
    // The join supplies today's title and recipient. Only attribute them to the original ask if unchanged.
    if (created && e.requestRevision === 1 && e.revision === 1) {
      return `<a href="${href}">${label} “${esc(e.requestTitle)}” of ${esc(e.requestTo)}</a>${revision}`;
    }
    const status = e.requestStatus ? ` (now ${esc(STATUS_LABELS[e.requestStatus] ?? e.requestStatus)})` : "";
    const current = `Current request “<bdi>${esc(e.requestTitle)}</bdi>” for <bdi>${esc(e.requestTo)}</bdi>`;
    return `${created ? "Created request" : label}${revision} · <a href="${href}">${current}</a>${status}`;
  }
  return label;
}

const ACTIVITY_STYLE = FILTER_STYLE + `
.timeline { padding:0; list-style:none; background:var(--card); border:1px solid var(--line); border-radius:12px; }
.timeline li { padding:16px 20px; scroll-margin-top:120px; }
.timeline li + li { border-top:1px solid var(--line); }
.timeline .meta { margin:0 0 4px; font-size:13px; gap:2px 12px; align-items:baseline; }
.timeline .meta bdi { color:var(--fg); font-weight:600; }
.timeline .meta span { margin-left:auto; font-variant-numeric:tabular-nums; }
.timeline p { margin:4px 0 0; color:var(--muted); font-size:15px; }
.timeline a { font-weight:600; text-underline-offset:3px; }
.timeline .compare { display:inline-block; margin-top:6px; font-size:14px; }
.timeline .trail { margin-bottom:6px; font-size:14px; color:var(--muted); }
.timeline .trail a { color:inherit; }
@media (max-width:480px) {
  .filters { display:grid; grid-template-columns:1fr 1fr; }
  .filters a:first-child { grid-column:1 / -1; }
  .timeline li { padding:12px 14px; }
  .timeline .meta bdi { flex-basis:100%; }
}
`;

type TimelineItem = ActivityItem | AccountActivity["items"][number];

function timeline(history: ActivityHistory | AccountActivity, query: ActivityQuery | AccountActivityQuery, parent = ""): string {
  const path = parent + "/activity";
  const { items, older, newer } = history;
  const position = (e: TimelineItem) => "cursor" in e ? e.cursor : e.seq;
  const filters = { "": "All", brain: "Task details", document: "Documents", image: "Images", request: "Requests" };
  const tabs = Object.entries(filters).map(([key, label]) => {
    const href = key ? path + "?type=" + key : path;
    return `<a href="${esc(href)}"${key === (query.type ?? "") ? ' aria-current="page"' : ""}>${label}</a>`;
  }).join("");
  const rows = items.map((e: TimelineItem) => {
    const base = "reference" in e ? brainPath(e.reference) : parent;
    const project = "reference" in e && !parent
      ? `<a href="/projects/${esc(e.projectToken)}"><bdi>${esc(e.projectName)}</bdi></a> / ` : "";
    const trail = "reference" in e
      ? `<div class="trail">${project}<a href="${esc(base)}"><bdi>${esc(brainTitle({ title: e.brainTitle }))}</bdi></a></div>` : "";
    const compare = e.comparable && e.documentId && e.revision && e.documentTitle
      ? `<a class="compare" href="${esc(`${base}/documents/${e.documentId}/compare?from=${e.revision - 1}&to=${e.revision}`)}"
aria-label="Compare revisions ${e.revision - 1} and ${e.revision} of ${esc(e.documentTitle)}">Compare revisions</a>` : "";
    return `<li id="change-${esc(String(position(e)))}">${trail}
<div class="meta"><bdi>${esc(e.clientName ?? "Unnamed client")}</bdi>${when(e.at)}${"reference" in e ? "" : `<span>#${e.seq}</span>`}</div>
<div>${activityTitle(base, e)}</div>${e.summary ? `<p dir="auto">${esc(e.summary)}</p>` : ""}${compare}</li>`;
  }).join("");
  const link = (label: string, cursor?: string) => {
    const search = [query.type && "type=" + query.type, cursor].filter(Boolean).join("&");
    return `<a href="${esc(search ? path + "?" + search : path)}">${label}</a>`;
  };
  const pages = [
    (query.before || query.after) && link("Latest activity"),
    newer && link("Newer changes", "after=" + position(items[0]!)),
    older && link("Older changes", "before=" + position(items.at(-1)!)),
  ].filter(Boolean).join("");
  return `<nav class="filters" aria-label="Activity type">${tabs}</nav>
${rows ? `<ol class="timeline" reversed>${rows}</ol>` : '<p class="empty">No matching changes on this page.</p>'}
${pages ? `<nav class="pages" aria-label="Activity pages">${pages}</nav>` : ""}`;
}

export function accountActivityPage(
  user: SiteUser, history: AccountActivity, query: AccountActivityQuery, project?: BrainSummary["project"],
): string {
  const path = project ? "/projects/" + project.token : "";
  const title = project ? "Project activity" : "Recent activity";
  const trail = project ? [{ href: path, label: project.name }] : [];
  const all = "/activity" + (query.type ? "?type=" + query.type : "");
  return page(
    project ? title + " · " + project.name : title,
    `${crumbs([{ href: "/", label: "Projects" }, ...trail, { label: title }])}
<h1>${title}</h1>
<p class="lead">Changes to ${project ? "active tasks in this project" : "your active tasks across all projects"}, newest first. Each task keeps a limited history.</p>
${project ? `<nav class="account-links widen" aria-label="Widen activity"><a href="${esc(all)}">Activity across all projects</a></nav>` : ""}
${timeline(history, query, path)}`,
    user,
    { styles: ACTIVITY_STYLE },
  );
}

export function activityPage(user: SiteUser, brain: BrainSummary, history: ActivityHistory, query: ActivityQuery): string {
  const base = brainPath(brain.reference);
  const { pruned, limit } = history;
  return page(
    `Task activity · ${brainTitle(brain)}`,
    `${crumbs([{ href: "/", label: "Projects" }, { href: `/projects/${brain.project.token}`, label: brain.project.name }, { href: base, label: brainTitle(brain) }, { label: "Activity" }])}
<h1>Task activity</h1>
<p class="lead">This task keeps up to ${limit.toLocaleString("en-GB")} ${limit === 1 ? "change" : "changes"}, newest first.${pruned ? " Older activity has been removed." : ""}</p>
${timeline(history, query, base)}`,
    user,
    { styles: ACTIVITY_STYLE },
  );
}

export function brainPage(
  user: SiteUser, brain: Omit<BrainIndex, "requests">, activity: ActivityItem[], requests: WebsiteRequest[],
): string {
  const base = brainPath(brain.reference);
  const docs = brain.documents.length
    ? `<ul class="list">${brain.documents
        .map(
          (d: DocumentSummary) =>
            `<li class="item"><a href="${esc(`${base}/documents/${d.id}`)}"><div class="name">${esc(d.title)}</div>${
              d.description ? `<div class="desc">${esc(d.description)}</div>` : ""
            }<div class="meta"><span>Revision ${d.revision}</span><span>${size(d.bytes)}</span><span>Updated ${when(d.updatedAt)}</span></div></a></li>`,
        )
        .join("")}</ul>`
    : `<p class="empty">No documents yet.</p>`;
  const images = brain.images.length
    ? `<ul class="gallery">${brain.images
        .map((i) => {
          const href = `${base}/images/${i.id}`;
          return `<li class="item"><a href="${esc(href)}"><img class="thumb" src="${esc(`${href}/raw`)}" alt="${esc(i.description || i.title)}" loading="lazy"><div class="cap"><div class="name">${esc(i.title)}</div>${
            i.description ? `<div class="desc">${esc(i.description)}</div>` : ""
          }<div class="meta"><span>${esc(imageType(i.mimeType))}</span>${dimensions(i) ? `<span>${dimensions(i)}</span>` : ""}<span>${size(i.bytes)}</span></div></div></a></li>`;
        })
        .join("")}</ul>`
    : "";
  const events = activity.length
    ? `<ul class="activity">${activity
        .map((e) => `<li><span>${activityTitle(base, e)}</span><bdi class="who">${esc(e.clientName ?? "Unnamed client")}</bdi>${when(e.at)}</li>`)
        .join("")}</ul>`
    : `<p class="empty">No activity yet.</p>`;
  return page(
    brainTitle(brain),
    `${crumbs([{ href: "/", label: "Projects" }, { href: `/projects/${brain.project.token}`, label: brain.project.name }, { label: brainTitle(brain) }])}
<h1>${esc(brainTitle(brain))} <span class="pill active">active</span></h1>
${brain.description ? `<p class="lead">${esc(brain.description)}</p>` : ""}
<code class="ref" title="Paste this reference into another agent's conversation">${esc(brain.reference)}</code>
<div class="meta"><span>${plural(brain.usage.documents, "document")} of ${brain.usage.limits.brainDocuments}</span><span>${size(brain.usage.bytes)} of ${size(brain.usage.limits.brainBytes)}</span>${
      brain.usage.images ? `<span>${plural(brain.usage.images, "image")} (${size(brain.usage.imageBytes)})</span>` : ""
    }<span>Created ${when(brain.createdAt)}</span><span>Updated ${when(brain.updatedAt)}</span></div>
<form class="archive" method="post" action="${esc(`${base}/archive`)}">
<div><label class="choice"><input type="checkbox" name="reader" value="1" aria-describedby="reader-note">Include offline reader</label>
<span id="reader-note">Extract the ZIP and open index.html. Keep your copy private.</span></div>
<button type="submit" class="btn" aria-describedby="archive-note">Download ZIP</button>
<span id="archive-note">Save documents, images and requests. The task stays open.</span>
</form>
${requestsSection(requests, base, user)}
<div class="compare-link"><h2 class="section">Documents</h2>
<nav class="task-tools" aria-label="Task tools"><a class="btn" href="${esc(searchUrl("", { project: brain.project, task: brain }))}">Search this task</a>
<a class="btn" href="${esc(base)}/links">Check task links</a></nav></div>${docs}
${images ? `<h2 class="section">Images</h2>${images}` : ""}
<div class="compare-link"><h2 class="section">Recent activity</h2><a class="btn" href="${esc(base)}/activity">View all activity</a></div>${events}`,
    user,
  );
}

const DOCUMENT_STYLE = LINK_STYLE + `
#history { scroll-margin-top:112px; }
#source-match { scroll-margin-top:clamp(120px, 30vh, 320px); outline:2px solid var(--accent); outline-offset:2px; }
.sections { background:var(--card); border:1px solid var(--line); border-radius:12px; margin-bottom:16px; }
.sections summary { padding:11px 16px; cursor:pointer; font-weight:600; color:var(--accent); }
.sections small { color:var(--muted); font-size:14px; font-weight:400; margin-inline-start:8px; }
.sections a small { display:inline-block; white-space:nowrap; }
.sections ul { list-style:none; padding:4px 16px 12px; margin:0; border-top:1px solid var(--line); }
.sections li { margin-inline-start:calc(var(--indent) * 14px); }
.sections a, .sections-back { display:block; min-height:40px; padding:7px 0; text-underline-offset:3px; }
.sections-back { width:fit-content; margin-top:8px; }
.md :is(h1,h2,h3,h4,h5,h6)[tabindex] { scroll-margin-top:112px; padding-inline-end:40px; }
.md :target { background:color-mix(in srgb,var(--accent) 7%,transparent); }
#history:focus-visible, .md [tabindex]:focus-visible, .sections :focus-visible, .section-link:focus-visible, .sections-back:focus-visible {
  outline:2px solid var(--accent); outline-offset:3px; border-radius:4px;
}
.md .section-link { position:absolute; inset-inline-end:0; top:0; width:36px; height:36px; display:grid; place-items:center;
  color:var(--muted); font-size:18px; font-weight:500; border-radius:6px; text-decoration:none; }
.md .section-link:is(:hover,:focus-visible) { color:var(--accent); background:var(--soft); }
`;

function sectionList(items: DocumentSection[]): string {
  if (items.length < 2) return "";
  const top = items.reduce((min, section) => Math.min(min, section.depth), 6);
  const links = items.map(({ id, label, depth, occurrence }) => {
    const count = occurrence ? ` <small>${esc(occurrence)}</small>` : "";
    return `<li style="--indent:${depth - top}"><a href="#${esc(id)}"><bdi>${escapeSectionLabel(label)}</bdi>${count}</a></li>`;
  });
  return `<details class="sections"><summary id="sections">On this page <small>${items.length} sections</small></summary>
<nav aria-label="Document sections"><ul>${links.join("")}</ul></nav></details>`;
}

export interface DocumentView {
  sections: DocumentSection[];
  match?: { start: number; end: number };
  brain: Pick<BrainSummary, "reference" | "project" | "title">;
  id: string;
  title: string;
  description: string;
  html: string;
  markdown: string;
  revision: number;
  latestRevision: number;
  latestTitle: string;
  bytes: number;
  updatedAt: string;
  updatedBy: string | null;
  history: { revision: number; kind: string; summary: string | null; clientName: string | null; at: string }[];
}

export function documentPage(user: SiteUser, d: DocumentView): string {
  const base = `${brainPath(d.brain.reference)}/documents/${d.id}`;
  const old = d.revision !== d.latestRevision;
  const sections = sectionList(d.sections);
  const { markdown, match } = d;
  // A span inside pre keeps the HTML parser from dropping a leading line break.
  const source = match
    ? esc(markdown.slice(0, match.start)) + `<mark id="source-match" tabindex="-1">${esc(markdown.slice(match.start, match.end))}</mark>` +
      esc(markdown.slice(match.end))
    : esc(markdown);
  const from = old ? d.revision : d.history[1]?.revision;
  const comparison = from && d.history.length >= 2
    ? `<a class="btn" href="${esc(`${base}/compare?from=${from}&to=${d.latestRevision}`)}">Compare revisions</a>`
    : "";
  const first = d.history.at(-1)?.revision;
  const saveHistory = first && first < d.latestRevision
    ? `<form class="archive" method="post" action="${esc(base)}/archive?from=${first}&amp;to=${d.latestRevision}">
<button type="submit" class="btn" aria-describedby="history-note">Download history ZIP</button>
<span id="history-note">Save revisions ${first} to ${d.latestRevision} with their change summaries. Images stay linked.</span>
</form>`
    : "";
  const history = d.history.length
    ? `<ul class="history">${d.history
        .map((h) => {
          const label = `Revision ${h.revision}`;
          const link = h.revision === d.revision ? `<span class="cur">${label}</span>` : `<a href="${esc(h.revision === d.latestRevision ? base : `${base}?revision=${h.revision}`)}">${label}</a>`;
          return `<li>${link} · ${esc(h.kind)} by ${esc(h.clientName ?? "Unnamed client")} · ${when(h.at)}${h.summary ? `<span class="sum">${esc(h.summary)}</span>` : ""}</li>`;
        })
        .join("")}</ul>`
    : `<p class="empty">No earlier revisions are kept.</p>`;
  return page(
    d.title,
    `${crumbs([
      { href: "/", label: "Projects" },
      { href: `/projects/${d.brain.project.token}`, label: d.brain.project.name },
      { href: brainPath(d.brain.reference), label: brainTitle(d.brain) },
      { label: d.title },
    ])}
<h1>${esc(d.title)}</h1>
${d.description ? `<p class="lead">${esc(d.description)}</p>` : ""}
<div class="meta"><span>Revision ${d.revision}${old ? ` of ${d.latestRevision}` : ""}</span><span>${size(d.bytes)}</span>${
      old ? "" : `<span>Updated ${when(d.updatedAt)}${d.updatedBy ? ` by ${esc(d.updatedBy)}` : ""}</span>`
    }</div>
${old ? `<p class="notice">You are viewing an older revision. <a href="${esc(base)}">See the latest (revision ${d.latestRevision})</a>.</p>` : ""}
<form class="archive" method="post" action="${esc(base)}/download?revision=${d.revision}">
<button type="submit" class="btn" aria-describedby="download-note">Download Markdown</button>
<span id="download-note">Save revision ${d.revision} as a .md file. Images stay linked.</span>
</form>
<div class="link-tools">
<details class="doc-links">
<summary>Link to this document</summary>
<p>Copy a Markdown link into another document or request on this task. A saved revision stays available while it’s in the history.</p>
<div>
<label>Latest version<textarea class="ref" readonly rows="3">${esc(documentReference(d.id, d.latestTitle))}</textarea></label>
<label>Revision ${d.revision} only<textarea class="ref" readonly rows="3">${esc(documentReference(d.id, d.title, d.revision))}</textarea></label>
</div>
</details>
<a href="${esc(base)}/links">Where this document is linked</a>
</div>
${sections}
<article class="md">${d.html || `<p class="lead">This document is empty.</p>`}</article>
${sections ? '<a class="sections-back" href="#sections">Back to sections</a>' : ""}
<details class="source"${match ? " open" : ""}><summary>Markdown source${match ? " · Revision " + d.revision : ""}</summary><pre><span>${source.replaceAll("\0", "\uFFFD")}</span></pre></details>
<div class="compare-link"><h2 class="section" id="history" tabindex="-1">History</h2>${comparison}</div>${saveHistory}${history}`,
    user,
    { styles: DOCUMENT_STYLE },
  );
}

const COMPARISON_STYLE = `
.pick { display:flex; gap:12px; align-items:end; flex-wrap:wrap; margin:20px 0 12px; }
.pick label { flex:1 1 120px; min-width:0; font-size:14px; font-weight:600; }
.pick select { display:block; width:100%; margin-top:4px; padding:8px; min-height:40px; border:1px solid var(--line); border-radius:8px; background:var(--card); color:inherit; font:400 16px system-ui,sans-serif; }
.chosen { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,265px),1fr)); gap:10px; margin:16px 0; }
.chosen div { padding:12px 14px; border:1px solid var(--line); border-radius:10px; background:var(--card); }
.chosen a { font-weight:600; }
.chosen p { font-size:14px; margin:4px 0 0; }
.field-change { margin:14px 0; }
.field-change h2 { font-size:16px; margin:0 0 2px; }
.field-change del, .removed { color:var(--err); }
.field-change ins, .added { color:var(--accent); }
.field-change ins { text-decoration:none; font-weight:600; }
.field-change .arrow { margin:0 8px; color:var(--muted); }
.counts { display:flex; flex-wrap:wrap; gap:4px 16px; margin:-4px 0 12px; font-size:14px; font-weight:600; }
.diff { border-radius:10px; border:1px solid var(--line); background:var(--card); overflow:hidden; }
.diff .row { display:grid; grid-template-columns:4.5ch 4.5ch 3ch minmax(0,1fr); font:13px/1.65 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; padding:2px 10px 2px 2px; }
.row > span { text-align:right; color:var(--muted); user-select:none; font-size:12px; }
.row > b { text-align:center; user-select:none; }
.row code { color:var(--fg); font:inherit; white-space:break-spaces; tab-size:2; unicode-bidi:plaintext; }
.diff .added { background:color-mix(in srgb, var(--accent) 10%, transparent); }
.diff .removed { background:color-mix(in srgb, var(--err) 9%, transparent); }
.diff .added .edit { --ink:var(--accent); }
.diff .removed .edit { --ink:var(--err); }
.diff .edit { background:color-mix(in srgb, var(--ink) 19%, transparent); box-shadow:none; font-weight:700; text-decoration:underline 2px var(--ink); text-underline-offset:3px; }
.diff .columns, .diff summary { font-weight:600; color:var(--muted); background:var(--soft); padding-block:6px; }
.diff summary { cursor:pointer; padding-inline:14px; font-size:14px; }
.diff summary:focus-visible { outline-offset:-3px; }
@media (max-width:450px) { .pick .btn { width:100%; } }
`;

export interface ComparisonView {
  brain: BrainSummary;
  id: string;
  history: RevisionInfo[];
  before?: RevisionInfo;
  after?: RevisionInfo;
  result: "invalid" | "missing" | "large" | { lines: RevisionLine[]; fromDescription: string; toDescription: string };
}

function revisionRow(line: RevisionLine, parts?: WordPart[]): string {
  const { before, after, text } = line;
  const [kind, symbol, label] = !before ? ["added", "+", `Added line ${after}`]
    : !after ? ["removed", "−", `Removed line ${before}`] : ["", "", `Line ${after}`];
  // Markdown uses trailing spaces for hard breaks. HTML parsers discard an unmarked NUL.
  const trimmed = text.trimEnd();
  const source = (s: string) => esc(s).replaceAll("\0", "<mark>␀</mark>");
  const body = parts ? parts.map(part => part.changed
    ? `<mark class="edit">${source(part.text)}</mark>` : source(part.text)).join("") : source(trimmed);
  const trailing = text.length > trimmed.length ? `<mark>${esc(text.slice(trimmed.length))}</mark>` : "";
  return `<div class="row ${kind}"><span aria-hidden="true">${before ?? ""}</span><span aria-hidden="true">${after ?? ""}</span><b aria-hidden="true">${symbol}</b><code><span class="sr">${label} </span>${body}${trailing}</code></div>`;
}

function lineChanges(lines: RevisionLine[]): string {
  const added = lines.filter((line) => !line.before).length;
  const removed = lines.filter((line) => !line.after).length;
  if (!added && !removed) return '<p class="empty">No changes to the Markdown source.</p>';

  const edits = wordChanges(lines);
  const row = (line: RevisionLine) => revisionRow(line, edits.get(line));
  // Keep three lines next to each change. Native details keeps all other lines available without scripts.
  const rows: string[] = [];
  for (let i = 0; i < lines.length;) {
    const start = i;
    while (i < lines.length && lines[i]!.before && lines[i]!.after) i++;
    const first = start === 0 ? start : start + 3;
    const last = i === lines.length ? i : i - 3;
    if (last - first >= 3) {
      rows.push(...lines.slice(start, first).map(row));
      rows.push(`<details><summary>${last - first} unchanged lines</summary>${lines.slice(first, last).map(row).join("")}</details>`);
      rows.push(...lines.slice(last, i).map(row));
    } else {
      rows.push(...lines.slice(start, i).map(row));
    }
    if (i < lines.length) rows.push(row(lines[i++]!));
  }
  return `<div class="counts"><span class="added">+ ${plural(added, "line")} added</span><span class="removed">− ${plural(removed, "line")} removed</span></div>
<div class="diff"><div class="row columns" aria-hidden="true"><span>Old</span><span>New</span><b></b>Source</div>${rows.join("")}</div>`;
}

function fieldChange(label: string, before: string, after: string): string {
  if (before === after) return "";
  const value = (s: string) => esc(s) || "<em>Empty</em>";
  return `<div class="field-change"><h2>${label}</h2><del><span class="sr">Before </span>${value(before)}</del><span class="arrow" aria-hidden="true">→</span><ins><span class="sr">After </span>${value(after)}</ins></div>`;
}

export function comparisonPage(user: SiteUser, d: ComparisonView): string {
  const { brain, before, after, history, result } = d;
  const base = `${brainPath(brain.reference)}/documents/${d.id}`;
  const picker = (name: string, label: string, selected?: RevisionInfo) => {
    const options = history.map(({ revision }) =>
      `<option value="${revision}"${revision === selected?.revision ? " selected" : ""}>Revision ${revision}</option>`
    ).join("");
    return `<label>${label}<select name="${name}" required>${options}</select></label>`;
  };
  const revision = (h: RevisionInfo) =>
    `<div><a href="${esc(base)}?revision=${h.revision}">Revision ${h.revision}</a> · ${esc(h.clientName ?? "Unnamed client")}<br><span class="muted">${when(h.at)}</span>${h.summary ? `<p>${esc(h.summary)}</p>` : ""}</div>`;
  let content: string;
  if (result === "invalid") {
    content = '<p class="notice">Choose two different revisions, with the earlier one first.</p>';
  } else if (result === "missing" || !before || !after) {
    content = '<p class="notice">One or both revisions are unavailable. Choose a pair from the saved history.</p>';
  } else {
    content = `<div class="chosen">${revision(before)}${revision(after)}</div>`;
    if (result === "large") {
      content += `<p class="notice">These revisions are too large to compare. Open them individually above. Each can have up to ${COMPARISON_BYTES / 1024} KiB and ${COMPARISON_LINES.toLocaleString("en-GB")} lines.</p>`;
    } else {
      content += fieldChange("Title", before.title, after.title) + fieldChange("Description", result.fromDescription, result.toDescription);
      content += `<h2 class="section">Markdown changes</h2>${lineChanges(result.lines)}`;
    }
  }
  return page(
    "Compare revisions",
    `${crumbs([
      { href: "/", label: "Projects" },
      { href: `/projects/${brain.project.token}`, label: brain.project.name },
      { href: brainPath(brain.reference), label: brainTitle(brain) },
      { href: base, label: history[0]?.title ?? "Document" },
    ])}
<h1>Compare revisions</h1>
${history.length < 2 ? '<p class="notice">There are fewer than two saved revisions of this document.</p>' : `
<form class="pick" method="get" action="${esc(base)}/compare">
${picker("from", "From revision", before ?? history[1])}
${picker("to", "To revision", after ?? history[0])}
<button type="submit" class="btn primary">Compare</button></form>
${content}`}`,
    user, { styles: COMPARISON_STYLE },
  );
}

export function imagePage(user: SiteUser, brain: BrainSummary, i: ImageSummary): string {
  const base = `${brainPath(brain.reference)}/images/${i.id}`;
  const raw = base + "/raw";
  return page(
    i.title,
    `${crumbs([
      { href: "/", label: "Projects" },
      { href: `/projects/${brain.project.token}`, label: brain.project.name },
      { href: brainPath(brain.reference), label: brainTitle(brain) },
      { label: i.title },
    ])}
<h1>${esc(i.title)}</h1>
${i.description ? `<p class="lead">${esc(i.description)}</p>` : ""}
<div class="meta"><span>${esc(imageType(i.mimeType))}</span>${dimensions(i) ? `<span>${dimensions(i)}</span>` : ""}<span>${size(i.bytes)}</span><span>Revision ${i.revision}</span><span>Updated ${when(i.updatedAt)}</span></div>
<p class="widen"><a href="${esc(base)}/links">Where this image is linked</a></p>
<figure class="figure"><a href="${esc(raw)}"><img src="${esc(raw)}" alt="${esc(i.description || i.title)}"></a></figure>
<form class="archive" method="post" action="${esc(base)}/download">
<button type="submit" class="btn" aria-describedby="download-note">Download original</button>
<span id="download-note">Save the ${esc(imageType(i.mimeType))} file (${size(i.bytes)}) without using the public link.</span>
</form>
<label for="image-markdown">Markdown for a document on this task</label>
<textarea class="ref" readonly rows="3" id="image-markdown">${esc(imageReference(i.id, i.title))}</textarea>
<p class="lead">Public link, for GitHub and other tools (anyone with it can view the image):</p>
<code class="ref">${esc(i.url)}</code>
<p class="lead">To stop using this address, ask your agent to replace the public link. Your picture stays in the task. The new link is public too. Update any places you shared the old link. Caches can keep it for an hour and saved copies can remain.</p>`,
    user,
  );
}

const CONFIRM_STYLE = `
.disconnect[open] { padding-top:12px; border-top:1px solid var(--line); }
.disconnect[open] .start, .disconnect:not([open]) .cancel { display:none; }
.disconnect p { margin:10px 0; font-size:15px; }
.disconnect button { background:var(--err); border-color:var(--err); color:var(--card); }
`;

const SESSION_STYLE = CONFIRM_STYLE + `
.session-times { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr)); gap:12px; margin:12px 0 0; }
.session-times dt { color:var(--muted); font-size:14px; }
.session-times dd { margin:2px 0 0; font-variant-numeric:tabular-nums; }
.panel .session-summary { color:var(--muted); font-size:15px; margin:4px 0 12px; }
.disconnect summary:focus-visible, .disconnect button:focus-visible { outline:2px solid var(--accent); outline-offset:3px; }
`;

export function imageSettingsPage(user: SiteUser): string {
  const blocked = user.blockExternalImages;
  return page(
    "External images",
    `${crumbs([{ href: "/", label: "Projects" }, { label: "External images" }])}
<h1>External images</h1>
<p class="lead">Opening a note with a picture from another site can tell that site your IP address and when you viewed the picture.</p>
<div class="panel">
<h2>${blocked ? "Blocked" : "Allowed"} in this browser</h2>
<p>${blocked
  ? "Documents and requests show a label in place of pictures linked from other sites."
  : "Documents and requests can load pictures from other sites over HTTPS."} Pictures saved on the task stay visible either way.</p>
<form method="post" action="/image-settings">
<button class="btn primary" type="submit" name="images" value="${blocked ? "allow" : "block"}">${blocked ? "Allow" : "Block"} external images</button>
</form>
</div>
<p>Blocking lasts for 180 days or until you clear this site’s cookies. It applies to everyone using this browser, including after signing out.</p>
<p>Reload any open notes after a change. Your agents, downloads and other browsers keep working as before.</p>
<p><a href="/">Back to projects</a></p>`,
    user, { styles: ".panel .btn.primary { margin-top:0; }" },
  );
}

export function browserSessionsPage(user: SiteUser, sessions: BrowserSessions, clerk: boolean, ended: boolean): string {
  const { started, expires, others } = sessions;
  const confirm = `<p class="session-summary">Each sign-in counts as a session. One device can have several.</p>
<details class="disconnect">
<summary class="btn danger"><span class="start">Sign out other browsers…</span><span class="cancel">Cancel</span></summary>
<form method="post" action="/sessions">
<p id="impact">End all other Agent Brain website sessions for <bdi>${esc(user.email)}</bdi>? This browser stays signed in. Other browsers will need to sign in again on their next request. Pages already open can remain visible.</p>
<button class="btn" type="submit" name="confirm" value="others" aria-describedby="impact">End other sessions</button>
</form></details>`;
  return page(
    "Browser sessions",
    `${crumbs([{ href: "/", label: "Projects" }, { label: "Browser sessions" }])}
<h1>Browser sessions</h1>
<p class="lead">Website sign-ins for <bdi>${esc(user.email)}</bdi></p>
${ended && !others ? '<p class="notice" role="status">This browser is still signed in. It is your only active website session.</p>' : ""}
<section class="panel"><h2>This browser</h2>
<dl class="session-times"><div><dt>Signed in</dt><dd>${when(started, true)}</dd></div>
<div><dt>Expires</dt><dd>${when(expires, true)}</dd></div></dl></section>
<section class="panel"><h2>${others ? plural(others, "other active session") : "No other active sessions"}</h2>
${others ? confirm : ""}</section>
${clerk ? '<p>Ending Agent Brain sessions leaves Clerk signed in. A browser still signed in to Clerk can reconnect. Manage those sessions in Clerk.</p>' : ""}
<p class="muted">This only affects the website. Manage <a href="/connections">connected agents</a> and <a href="/keys">API keys</a> separately.</p>`,
    user, { styles: SESSION_STYLE },
  );
}

const CONNECTION_STYLE = CONFIRM_STYLE + `
.connection h2 { margin:0; font-size:18px; }
.connection .permissions { margin:10px 0 14px; padding-left:20px; font-size:15px; }
`;

const WEBHOOK_STYLE = CONNECTION_STYLE + `
.webhook .scope { margin:4px 0 10px; }
.webhook .disconnect { margin-top:14px; }
.webhook :focus-visible { outline:2px solid var(--accent); outline-offset:3px; }
.webhook .host { font-weight:600; }
.webhook .retry { color:var(--err); }
`;

export function webhooksPage(
  user: SiteUser, list: ReturnType<EventService["listWebhooks"]>, number: number, notice?: "stopped" | "changed",
): string {
  const rows = list.items.map((item, index) => {
    const host = `<bdi class="host">${esc(item.host)}</bdi>`;
    const tag = `<code>${esc(item.tag)}</code>`;
    const event = item.recipient ? `New requests for <bdi>${esc(item.recipient)}</bdi>` : "Task changes";
    const scope = item.task
      ? `<bdi>${esc(item.task.project)}</bdi> / <a href="${esc(brainPath(item.task.reference))}"><bdi>${esc(item.task.title)}</bdi></a>`
      : item.allTasks ? "All active tasks" : "Task no longer active";
    return `<li class="item connection webhook"><div>
<h2 id="event-${index}">${event}</h2>
<p class="scope">${scope}</p>
<div id="destination-${index}">To ${host} · ${esc(item.source)} · <bdi>${esc(item.name)}</bdi></div>
<div class="meta"><span>Subscription ending ${tag}</span><span>Started ${when(item.createdAt, true)}</span>
<span>Expires ${when(item.expiresAt, true)}</span>
${item.retryAt ? `<span class="retry">Retry due ${when(item.retryAt, true)}</span>` : ""}</div>
<details class="disconnect">
<summary class="btn danger" aria-describedby="event-${index} destination-${index}"><span class="start">Stop…</span><span class="cancel">Cancel</span></summary>
<form method="post" action="/webhooks">
<p id="impact-${index}">Stop sending notifications to ${host} for the subscription ending ${tag}? This cancels queued notifications. A notification already on its way can still arrive. The agent stays connected and can subscribe again.</p>
<input type="hidden" name="review" value="${esc(item.reviewId)}">
<button class="btn" type="submit" name="confirm" value="stop" aria-describedby="impact-${index}">Stop this subscription</button>
</form></details></div></li>`;
  }).join("");
  const pages = number > 1 || list.hasMore
    ? `<nav class="pages" aria-label="Webhook pages">${number > 1 ? `<a href="/webhooks?page=${number - 1}">Previous page</a>` : ""}
<span>Page ${number}</span>${list.hasMore ? `<a href="/webhooks?page=${number + 1}">Next page</a>` : ""}</nav>` : "";
  const empty = number === 1 ? "No webhook subscriptions. When an agent subscribes to notifications, they will appear here." : "No subscriptions on this page.";
  return page(
    "Webhook subscriptions",
    `${crumbs([{ href: "/", label: "Projects" }, { href: "/connections", label: "Connected agents" }, { label: "Webhook subscriptions" }])}
<h1>Webhook subscriptions</h1>
<p class="lead">See where your agents asked us to send notifications. Only the destination host is shown. Agents can also check for changes by polling or through a channel.</p>
${notice === "stopped" ? '<p class="notice" role="status">Subscription stopped. The agent stays connected.</p>' : ""}
${notice === "changed" ? '<p class="notice" role="alert">That subscription changed or is no longer available. Nothing was stopped. Review the current list.</p>' : ""}
${rows ? `<ul class="list">${rows}</ul>` : `<p class="empty">${empty}</p>`}${pages}
<p>To end access, manage <a href="/connections">connected agents</a> or <a href="/keys">API keys</a>.</p>`,
    user, { styles: WEBHOOK_STYLE },
  );
}

export function connectionsPage(user: SiteUser, list: ConnectionList, number: number, disconnected: boolean, webhooks = false): string {
  const rows = list.items.map((item) => {
    const tag = esc(item.id.slice(-8));
    const labels = item.project ? PROJECT_SCOPES : SCOPES;
    return `<li class="item connection"><div>
<h2><bdi>${esc(item.name)}</bdi></h2>
<div class="meta">${item.host ? `<span>${esc(item.host)}</span>` : ""}<span>Sign-in <code>${tag}</code></span><span>Expires ${when(item.expiresAt)} unless renewed</span></div>
${item.project ? `<p>One project · <bdi>${esc(item.project.name)}</bdi></p>` : "<p>All projects</p>"}
<ul class="permissions">${item.scopes.map((scope) => `<li>${esc(labels[scope])}</li>`).join("")}</ul>
<details class="disconnect"><summary class="btn danger"><span class="start">Disconnect…</span><span class="cancel">Cancel</span></summary>
<form method="post" action="/connections">
<p>End sign-in <code>${tag}</code> for <bdi>${esc(item.name)}</bdi>? The agent will need fresh consent to use this connection. Other sign-ins and your tasks stay as they are.</p>
<input type="hidden" name="connection" value="${esc(item.id)}">
<button class="btn" type="submit">Disconnect this sign-in</button>
</form></details></div></li>`;
  }).join("");
  const empty = number === 1 ? "No active sign-ins. Agents you connect through a browser will appear here." : "No sign-ins on this page.";
  const pages = number > 1 || list.hasMore
    ? `<nav class="pages" aria-label="Connections">${number > 1 ? `<a href="/connections?page=${number - 1}">Previous page</a>` : ""}
<span>Page ${number}</span>${list.hasMore ? `<a href="/connections?page=${number + 1}">Next page</a>` : ""}</nav>` : "";
  return page(
    "Connected agents",
    `${crumbs([{ href: "/", label: "Projects" }, { label: "Connected agents" }])}
<h1>Connected agents</h1>
<p class="lead">Each sign-in lists the permissions you gave an agent through your browser. Agents supply their own names. Manage <a href="/keys">API keys separately</a>.</p>
${webhooks ? '<p>To stop notifications without disconnecting an agent, open <a href="/webhooks">Webhook subscriptions</a>.</p>' : ""}
${disconnected ? '<p class="notice" role="status">This sign-in has been disconnected.</p>' : ""}
${rows ? `<ul class="list">${rows}</ul>` : `<p class="empty">${empty}</p>`}${pages}`,
    user, { styles: CONNECTION_STYLE },
  );
}

export interface ApiKeysView {
  renamed?: string;
  webhooks?: boolean;
  keys: ApiKeySummary[];
  projects: { token: string; name: string }[];
  mcpUrl: string;
  /** The full key, shown only on the page that created it. */
  created?: { key: string; summary: ApiKeySummary };
  draft?: { name: string; access: string; lifetime: string; projects: string[]; requireProject: boolean };
  error?: string;
  notice?: string;
}

function accessLabel(k: ApiKeySummary): string {
  return k.access === "write" ? "Read and write" : "Read-only";
}

const KEY_STYLE = CONFIRM_STYLE + `
.panel select { width:100%; padding:10px 12px; border:1px solid var(--line); border-radius:8px; background:var(--card); color:inherit; font:inherit; font-size:16px; }
.item > .keyrow { display:flex; flex-wrap:wrap; align-items:center; gap:12px 16px; }
.keyrow .grow { flex:1 1 260px; min-width:0; }
.item[id^=key-] { scroll-margin-top:112px; }
.item[id^=key-]:target { border-color:var(--accent); }
.keyrow .saved { font-size:14px; font-weight:600; margin-top:6px; }
.keyrow .disconnect[open] { flex:1 0 100%; min-width:0; }
`;

function apiKeyFacts(k: ApiKeySummary): string {
  const hint = `<code>${esc(k.hint)}…</code>`;
  const projects = k.projects ? `Only ${k.projects.map((p) => esc(p.name)).join(", ")}` : "All projects";
  return `<div class="meta"><span>${hint}</span><span>${accessLabel(k)}</span><span>${projects}</span><span>${k.expiresAt ? `Expires ${when(k.expiresAt, true)}` : "No expiry"}</span><span>Created ${when(k.createdAt)}</span><span>${k.lastUsedAt ? `Last used ${when(k.lastUsedAt)}` : "Never used"}</span></div>`;
}

export function renameKeyPage(user: SiteUser, k: ApiKeySummary, error?: string): string {
  const id = esc(k.id);
  const name = esc(k.name);
  const back = `/keys#key-${id}`;
  return page("Rename API key",
    `${crumbs([{ href: "/", label: "Projects" }, { href: back, label: "API keys" }, { label: "Rename" }])}
<h1>Rename API key</h1>
<p class="lead">The agent keeps the same key, access and subscriptions. Earlier activity keeps the old name.</p>
<form class="panel" method="post" action="/keys/${id}/rename">
<h2><bdi>${name}</bdi></h2>
${apiKeyFacts(k)}
<input type="hidden" name="previous" value="${name}">
<label class="field" for="key-name">New name</label>
${error ? `<p class="error" id="name-error" role="alert">${esc(error)}</p>` : ""}
<input id="key-name" name="name" type="text" value="${name}" maxlength="${MAX_KEY_NAME_LENGTH}" required autocomplete="off"${error ? ' aria-describedby="name-error"' : ""}>
<button class="btn primary" type="submit">Save name</button>
<a class="btn" href="${back}">Cancel</a>
</form>`, user);
}

function apiKeyRow(k: ApiKeySummary, renamed: boolean): string {
  const name = `<bdi>${esc(k.name)}</bdi>`;
  const hint = `<code>${esc(k.hint)}…</code>`;
  const id = esc(k.id);
  return `<li class="item" id="key-${id}" tabindex="-1"><div class="keyrow"><div class="grow"><div class="name">${name}</div>
${apiKeyFacts(k)}
${renamed ? '<div class="saved" role="status">Name saved. The key is still active.</div>' : ""}</div>
<a class="btn" href="/keys/${id}/rename">Rename<span class="sr"> ${name} ${hint}</span></a>
<details class="disconnect" name="revoke"><summary class="btn danger"><span class="start">Revoke…</span><span class="cancel">Cancel</span><span class="sr"> ${name} ${hint}</span></summary>
<form method="post" action="/keys/${id}/revoke">
<p id="impact-${id}">Revoke <strong>${name}</strong> (${hint})? Agents using this key will lose access and its event subscriptions will be removed. Its temporary image links will stop working. You can’t undo this. Other keys, tasks and public image URLs stay as they are.</p>
<button class="btn" type="submit" aria-describedby="impact-${id}">Revoke this key</button>
</form></details></div></li>`;
}

export function apiKeysPage(user: SiteUser, v: ApiKeysView): string {
  const created = v.created
    ? `<div class="notice" role="status"><strong>Copy this key now.</strong> It will not be shown again. Anyone with it can act as you within its limits. ${v.created.summary.expiresAt ? `It expires on ${when(v.created.summary.expiresAt, true)}.` : "It stays active until revoked."}</div>
<code class="ref secret" id="new-key">${esc(v.created.key)}</code>
<p class="muted">Send it as <code>Authorization: Bearer &lt;key&gt;</code> to <code>${esc(v.mcpUrl)}</code>, for example:</p>
<pre class="example">curl ${esc(v.mcpUrl)} \\
  -H 'Authorization: Bearer ${esc(v.created.key)}' \\
  -H 'Content-Type: application/json' \\
  -H 'Accept: application/json, text/event-stream' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_projects","arguments":{}}}'</pre>`
    : "";
  const list = v.keys.length
    ? `<ul class="list">${v.keys.map(k => apiKeyRow(k, k.id === v.renamed)).join("")}</ul>`
    : `<p class="empty">No API keys yet.</p>`;
  const { draft } = v;
  const access = draft?.access ?? "write";
  const lifetime = draft?.lifetime ?? "never";
  const validLifetime = KEY_LIFETIMES.some(item => item.value === lifetime);
  const chosen = new Set(draft?.projects);
  // A stale selection must not turn into an empty, unrestricted submission.
  const requireProject = draft?.requireProject || v.projects.filter(p => chosen.has(p.token)).length < chosen.size;
  const projects = v.projects.length
    ? `<div class="projects-pick">${v.projects
        .map((p) => `<label class="choice"><input type="checkbox" name="projects" value="${esc(p.token)}"${chosen.has(p.token) ? " checked" : ""}><span>${esc(p.name)}</span></label>`)
        .join("")}</div>`
    : `<p class="muted">You have no projects yet.</p>`;
  return page(
    "API keys",
    `<h1>API keys</h1><p class="lead">For agents that cannot sign in through a browser, such as a server calling the Claude API. A key acts as you on the MCP server, within the limits you set. Keys cannot close brains.</p>
<p>To manage browser sign-ins, see <a href="/connections">Connected agents</a>.</p>
${v.webhooks ? '<p>To stop notifications without revoking a key, open <a href="/webhooks">Webhook subscriptions</a>.</p>' : ""}
${v.notice ? `<div class="notice" role="status">${esc(v.notice)}</div>` : ""}
${created}
<form class="panel" method="post" action="/keys">
<h2>Create a key</h2>
${v.error ? `<p class="error" role="alert">${esc(v.error)}</p>` : ""}
<label class="field" for="key-name">Name</label>
<input id="key-name" name="name" type="text" value="${esc(draft?.name ?? "")}" maxlength="${MAX_KEY_NAME_LENGTH}" required placeholder="Change Request intake agent" autocomplete="off">
<label class="field" for="key-lifetime">Key lifetime</label>
<select id="key-lifetime" name="lifetime" required aria-describedby="lifetime-hint">
${validLifetime ? "" : '<option value="" selected>Choose a lifetime</option>'}
${KEY_LIFETIMES.map(({ value, label }) => `<option value="${value}"${value === lifetime ? " selected" : ""}>${label}</option>`).join("")}</select>
<p class="muted" id="lifetime-hint">Choose how long the agent needs access. When the key expires, requests and event delivery stop and the key leaves this list.</p>
<fieldset><legend>Access</legend>
<label class="choice"><input type="radio" name="access" value="write"${access === "write" ? " checked" : ""} required><span>Read and write: read, create and change brains and documents</span></label>
<label class="choice"><input type="radio" name="access" value="read"${access === "read" ? " checked" : ""} required><span>Read-only</span></label>
</fieldset>
<fieldset><legend>Projects</legend>
${requireProject
  ? '<input type="hidden" name="require_project" value="1"><p class="muted">A selected project is unavailable. Choose at least one project or <a href="/keys">start again</a> to allow all projects.</p>'
  : '<p class="muted" style="margin:0">Leave all unticked to allow every project, including new ones. A key limited to projects cannot create new ones.</p>'}
${projects}
</fieldset>
<button class="btn primary" type="submit"${requireProject && !v.projects.length ? " disabled" : ""}>Create key</button>
</form>
<h2 class="section">Your keys</h2>
${list}`,
    user, { styles: KEY_STYLE },
  );
}
