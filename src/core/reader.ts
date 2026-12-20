import { BrainError } from "./errors.js";
import { escapeHtml as esc, renderDocument, taskMarkdown, type RenderOptions } from "./markdown.js";
import { byteLength, type BrainExport } from "./store.js";

const STYLE = `
:root {
  color-scheme:light dark;
  --bg:#f7f7f4; --paper:#fff; --ink:#19201e; --muted:#56615d; --line:#d9dfda;
  --accent:#185d4b; --soft:#e9f1ec; --warn:#925016;
}
@media (prefers-color-scheme:dark) {
  :root { --bg:#121715; --paper:#1c2320; --ink:#f0f4ee; --muted:#a4b4ad; --line:#34423c;
    --accent:#87d6b7; --soft:#223c32; --warn:#f3bf84; }
}
* { box-sizing:border-box; }
body { margin:0; color:var(--ink); background:var(--bg); font:16px/1.6 system-ui,sans-serif; overflow-wrap:anywhere; }
main { max-width:840px; margin:auto; padding:18px 20px 70px; }
a { color:var(--accent); text-underline-offset:3px; }
a:focus-visible, [tabindex]:focus-visible { outline:3px solid var(--accent); outline-offset:3px; }
header { display:flex; align-items:center; gap:8px 18px; flex-wrap:wrap; border-bottom:1px solid var(--line); padding:0 0 16px; }
header strong { margin-right:auto; }
header span, .meta, .muted { color:var(--muted); font-size:14px; }
.eyebrow { margin:24px 0 6px; color:var(--accent); font-size:14px; font-weight:650; }
h1, h2, h3 { line-height:1.25; }
h1 { font-size:clamp(25px,4vw,36px); margin:0 0 8px; }
h2 { font-size:20px; margin:28px 0 12px; }
h2 small { font-weight:500; color:var(--muted); font-size:15px; padding-left:6px; }
.meta { display:flex; flex-wrap:wrap; gap:3px 14px; margin:10px 0; }
.note { padding:12px 16px; border-left:3px solid var(--accent); background:var(--soft); font-size:14px; margin:18px 0; }
.rows { display:grid; list-style:none; padding:0; gap:8px; }
.rows a { display:flex; flex-wrap:wrap; align-items:center; gap:4px 14px; text-decoration:none; padding:13px 16px;
  background:var(--paper); border:1px solid var(--line); border-radius:10px; }
.rows a:hover { border-color:var(--accent); }
.rows bdi { font-weight:650; flex:1 1 240px; min-width:0; }
.photos { grid-template-columns:repeat(auto-fill,minmax(min(100%,180px),1fr)); }
.photos img { width:100%; height:132px; object-fit:contain; }
article { padding:clamp(14px,3vw,26px); background:var(--paper); border:1px solid var(--line); border-radius:12px; margin:20px 0; }
article > :first-child { margin-top:0; } article > :last-child { margin-bottom:0; }
article h1 { font-size:24px; } .section-link,.anchor { margin:0 5px; font-size:.8em; }
article img { max-width:100%; height:auto; }
code { font-size:.9em; }
pre, .table-wrap { overflow-x:auto; } pre { border-radius:8px; padding:12px 14px; background:var(--bg); }
table { border-collapse:collapse; } th, td { border:1px solid var(--line); padding:6px 10px; }
.align-left { text-align:left; } .align-right { text-align:right; } .align-center { text-align:center; }
blockquote { margin-inline:0; padding-left:14px; border-left:3px solid var(--line); }
.omitted, .blocked-image { font-size:14px; color:var(--warn); }
nav { display:flex; flex-wrap:wrap; gap:4px 16px; font-size:15px; }
nav a { padding:8px 0; }
@media (max-width:480px) { main { padding-inline:14px; } .rows a { padding:12px; } }
@media print { body { background:white; color:black; } header, nav, .section-link, .anchor { display:none; } pre { white-space:pre-wrap; } }
`;

type Add = (path: string, content: string) => string;

/** Bound the extra rendering work separately from the size of the ZIP. */
function checkReaderSize(snapshot: BrainExport) {
  let total = 0;
  const check = (text: string) => {
    const bytes = byteLength(text);
    total += bytes;
    if (bytes > 128 * 1024 || total > 2 * 1024 * 1024) {
      throw new BrainError("limit_exceeded", "The offline reader supports up to 128 KiB per Markdown file and 2 MiB of Markdown in total. Clear Include offline reader to download the original files.");
    }
  };
  for (const doc of snapshot.documents) check(doc.markdown);
  for (const r of snapshot.requests) {
    check(r.details);
    if (r.result) check(r.result);
  }
}

function page(title: string, body: string, index = false): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'self'; form-action 'none'; base-uri 'none'">
<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)} · Agent Brain</title>
<link rel="stylesheet" href="${index ? "reader/" : ""}style.css"></head>
<body><main><header>${index ? "<strong>Agent Brain</strong>" : '<strong><a href="../index.html">Back to task</a></strong>'}
<span>Offline copy</span></header>${body}</main></body></html>\n`;
}

function heading(label: string, title: string, description?: string | null) {
  return `<p class="eyebrow">${esc(label)}</p><h1><bdi>${esc(title)}</bdi></h1>${description ? `<p>${esc(description)}</p>` : ""}`;
}

function file(kind: string, i: number) {
  return kind + "-" + String(i + 1).padStart(3, "0") + ".html";
}

const date = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
function when(iso: string) {
  return `<time datetime="${esc(iso)}">${date.format(new Date(iso))} UTC</time>`;
}

function section(id: string, name: string, rows: string[]) {
  if (!rows.length) return "";
  return `<h2 id="${id}" tabindex="-1">${name} <small>${rows.length}</small></h2>
<ul class="rows${id === "images" ? " photos" : ""}">${rows.join("\n")}</ul>`;
}

/** Only the snapshot supplies destinations. No outside address or website session is needed. */
export function readingPages(snapshot: BrainExport, images: { id: string; path: string }[], add: Add) {
  checkReaderSize(snapshot);
  const { documents, requests, project, exportedAt, finalCursor, reference } = snapshot;
  const title = snapshot.title ?? "Untitled task";
  const offline: NonNullable<RenderOptions["offline"]> = {
    documents: new Map(documents.map((d, i) => [d.id, { path: file("document", i), revision: d.revision }])),
    requests: new Map(requests.map((r, i) => [r.id, file("request", i)])),
    images: new Map(images.map(i => [i.id, "../" + i.path])),
  };
  // Supply the usual task bases for the first pass that computes heading IDs.
  const options = { ...taskMarkdown(""), offline };
  add("reader/style.css", STYLE);

  const notes = documents.map((d, i) => {
    const path = file("document", i);
    const doc = renderDocument(d.markdown, options);
    const meta = "Revision " + d.revision;
    add("reader/" + path, page(d.title, `${heading(title, d.title, d.description)}
<p class="muted">${meta} · ${when(d.updatedAt)}</p>
<article>${doc.html || "<p>This document is empty.</p>"}</article>
<nav><a href="../index.html#documents">Back to documents</a></nav>`));
    return `<li><a href="reader/${path}"><bdi>${esc(d.title)}</bdi><span class="muted">${meta}</span></a></li>`;
  });

  const pictures = snapshot.images.map((img, i) => {
    const path = esc(images[i]!.path);
    return `<li><a href="${path}"><img src="${path}" loading="lazy" alt="${esc(img.description)}"><bdi>${esc(img.title)}</bdi></a></li>`;
  });

  const renderPart = (text: string, part: "details" | "result") =>
    renderDocument(text, { ...options, offline: { ...offline, part } }).html;
  const handovers = requests.map((r, i) => {
    const path = file("request", i);
    const label = `<bdi>${esc(r.to)}</bdi> · ${esc(r.status)}`;
    add("reader/" + path, page(r.title, `${heading(title, r.title)}
<p class="muted">For ${label} · Revision ${r.revision} · ${when(r.updatedAt)}</p>
<h2 id="details" tabindex="-1">Details</h2>
<article>${renderPart(r.details, "details") || "<p>No details supplied.</p>"}</article>
<h2 id="result" tabindex="-1">Result</h2>
<article>${r.result ? renderPart(r.result, "result") : "<p>No result recorded.</p>"}</article>
<nav><a href="../index.html#requests">Back to requests</a></nav>`));
    return `<li><a href="reader/${path}"><bdi>${esc(r.title)}</bdi><span class="muted">${label}</span></a></li>`;
  });

  const groups = [["documents", "Documents", notes], ["images", "Images", pictures], ["requests", "Requests", handovers]] as const;
  const jump = groups.filter(([, , rows]) => rows.length).map(([id, name]) => `<a href="#${id}">${name}</a>`);
  const body = groups.map(([id, name, rows]) => section(id, name, rows)).join("\n");
  add("index.html", page(title, `${heading(project.name, title, snapshot.description)}
<div class="meta"><span>Saved ${when(exportedAt)}</span><span>Cursor ${esc(finalCursor)}</span></div>
<p class="note">Keep this copy private. It contains the current files at the time of download. Outside links and pictures are inactive. See the original Markdown for their addresses.</p>
${jump.length > 1 ? `<nav aria-label="Contents">${jump.join("")}</nav>` : ""}
${jump.length ? body : "<p>No documents, images or requests in this task.</p>"}
<p class="muted"><code>${esc(reference)}</code></p>`, true));
}
