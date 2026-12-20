import hljs from "highlight.js/lib/common";
import { Marked, Parser, type Tokens } from "marked";

/**
 * Render agent-written Markdown to HTML for the read-only website.
 *
 * Content comes from agents, so it is treated as untrusted:
 * - raw HTML in the Markdown is shown as text, never passed through;
 * - links keep only http(s), mailto and same-site targets;
 * - images load only over https, or from the brain itself via "image:<id>";
 * - everything else is escaped by marked or highlight.js.
 * GitHub-flavoured Markdown (tables, task lists, strikethrough, autolinks) is on.
 */

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Return a safe href, or null when the target uses a scheme we do not allow. */
export function safeHref(href: string, opts: { images?: boolean } = {}): string | null {
  // Browsers ignore control characters and whitespace inside schemes ("java\tscript:"), so strip them first.
  // eslint-disable-next-line no-control-regex
  const cleaned = href.replace(/[\u0000-\u001f\u007f\s]+/g, "");
  if (!cleaned) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(cleaned)?.[1]?.toLowerCase();
  if (opts.images) return scheme === "https" ? cleaned : null;
  if (scheme === undefined) {
    // Relative links and fragments. Protocol-relative "//host" links leave the site, so require an explicit scheme.
    return cleaned.startsWith("//") || cleaned.startsWith("\\") ? null : cleaned;
  }
  return scheme === "http" || scheme === "https" || scheme === "mailto" ? cleaned : null;
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/<[^>]*>/g, "")
    .replace(/&[a-z0-9#]+;/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 80)
    .replace(/[\uD800-\uDBFF]$/, "");
}

function highlight(code: string, lang: string | undefined): { html: string; language: string | null } {
  const name = lang?.trim().split(/\s+/)[0]?.toLowerCase();
  if (name && hljs.getLanguage(name)) {
    return { html: hljs.highlight(code, { language: name, ignoreIllegals: true }).value, language: name };
  }
  return { html: escapeHtml(code), language: name || null };
}

/** Matches an in-brain image reference, ![alt](image:<id>). */
const IMAGE_REF = /^image:([0-9a-z]{16})$/i;

/** Keep the example on one line and stop the title from closing the Markdown label. */
export function imageReference(id: string, title: string): string {
  const label = title.replace(/[\r\n\t\u2028\u2029]+/g, " ").replace(/[\\[\]`]/g, "\\$&");
  return `![${label}](image:${id})`;
}

export interface RenderOptions {
  /** Site path of the brain's images, for example /brains/<project>/<brain>/images. Enables image:<id> references. */
  imageBase?: string;
  /** Site path of the current task's documents. Never supplied by the Markdown author. */
  documentBase?: string;
  /** Site path of the current task's private request pages. */
  requestBase?: string;
  /** Hide HTTPS embeds in this browser. Task images still use the private image base. */
  blockExternalImages?: boolean;
  /** Relative paths generated for one extracted task archive. */
  offline?: {
    documents: ReadonlyMap<string, { revision: number; path: string }>;
    requests: ReadonlyMap<string, string>;
    images: ReadonlyMap<string, string>;
    /** Request details and the result share one HTML file. */
    part?: "details" | "result";
  };
}

export function taskMarkdown(base: string, blockExternalImages = false): RenderOptions {
  return { blockExternalImages, imageBase: base + "/images", documentBase: base + "/documents", requestBase: base + "/requests" };
}

/** The title is literal text, including any Markdown punctuation it contains. */
function linkLabel(title: string): string {
  return title.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").replace(/[\\[\]`*_~<>|&()]/g, "\\$&");
}

export function documentReference(id: string, title: string, revision?: number): string {
  const label = linkLabel(title);
  return revision ? `[${label}, revision ${revision}](document:${id}?revision=${revision})` : `[${label}](document:${id})`;
}

export function requestReference(id: string, title: string, result = false): string {
  const label = linkLabel(title);
  return result ? `[${label}, result](request:${id}#result)` : `[${label}](request:${id})`;
}

/** Share the grammar between the signed-in website, incoming links and offline copies. */
function itemTarget(href: string) {
  const request = /^request:([0-9a-hjkmnp-tv-z]{16})(#result)?$/i.exec(href);
  if (request) return { collection: "requests" as const, id: request[1]!.toLowerCase(), suffix: request[2] ? "#result" : "" };
  const ref = /^document:([0-9a-hjkmnp-tv-z]{16})(?:\?revision=([1-9]\d{0,15}))?(?:#(.+))?$/i.exec(href);
  if (!ref) return null;
  const [, id, revision, fragment] = ref;
  if (revision && !Number.isSafeInteger(Number(revision))) return null;
  let section = "";
  if (fragment) {
    try {
      section = decodeURIComponent(fragment);
    } catch {
      return null;
    }
    if (!/^h-[\p{L}\p{N}-]+$/u.test(section)) return null;
  }
  return { collection: "documents" as const, id: id!.toLowerCase(), revision, suffix: section ? "#" + section : "" };
}

function itemHref(target: NonNullable<ReturnType<typeof itemTarget>>, opts: RenderOptions): string | null {
  const base = target.collection === "documents" ? opts.documentBase : opts.requestBase;
  if (!base) return null;
  const query = target.collection === "documents" && target.revision ? "?revision=" + target.revision : "";
  return base + "/" + target.id + query + target.suffix;
}

export type LinkCollection = "documents" | "images" | "requests";
export type ItemTarget = NonNullable<ReturnType<typeof itemTarget>> | { collection: "images"; id: string; suffix: "" };

/** Check the same Markdown destinations as the website, without rendering or highlighting any source. */
export function visitItemLinks(markdown: string, visit: (target: ItemTarget) => void): void {
  const marked = new Marked({ gfm: true, breaks: false });
  const tokens = marked.lexer(markdown);
  marked.walkTokens(tokens, token => {
    if (token.type === "image") {
      // The renderer treats the alt text literally. Skip any links Marked found inside it.
      const image = token as Tokens.Image;
      image.tokens = [];
      const ref = IMAGE_REF.exec(image.href.trim());
      if (ref) visit({ collection: "images", id: ref[1]!.toLowerCase(), suffix: "" });
    } else if (token.type === "link") {
      const { href } = token as Tokens.Link;
      const target = itemTarget(href);
      if (target) visit(target);
    }
  });
}

export function countItemLinks(markdown: string, collection: LinkCollection, id: string): number {
  let count = 0;
  visitItemLinks(markdown, target => {
    if (target.collection === collection && target.id === id) count++;
  });
  return count;
}

export interface DocumentSection {
  id: string;
  depth: number;
  label: string;
  occurrence?: string;
}

/** Preserve named character references in ordinary Markdown text, after escaping markup. */
export function escapeSectionLabel(label: string): string {
  return escapeHtml(label).replace(/&amp;([a-z][a-z0-9]{1,31};)/gi, "&$1");
}

function parseMarkdown(markdown: string, opts: RenderOptions, document: boolean, starts?: number[]) {
  // A reading preference must not change the target of a saved section link.
  let collectingHeadings = document;
  // IDs are local to this rendering. A generated suffix can also be a literal heading.
  const nextSuffix = new Map<string, number>();
  const headings = new Map<Tokens.Heading, DocumentSection>();
  const prefix = opts.offline?.part ? opts.offline.part + "-" : "";
  function headingId(inner: string) {
    const base = prefix + "h-" + (slug(inner) || "section");
    let id = base;
    let n = nextSuffix.get(base) ?? 1;
    while (nextSuffix.has(id)) id = base + "-" + n++;
    nextSuffix.set(id, 1);
    nextSuffix.set(base, n);
    return id;
  }

  function sectionLink(href: string) {
    if (!document || !href.startsWith("#")) return href;
    let fragment: string;
    try {
      fragment = decodeURIComponent(href.slice(1));
    } catch {
      return href;
    }
    if (nextSuffix.has(fragment)) return href;
    if (prefix && nextSuffix.has(prefix + fragment)) return "#" + prefix + fragment;
    const id = prefix + "h-" + fragment.toLowerCase().replace(/\s+/g, "-");
    return nextSuffix.has(id) ? "#" + id : href;
  }

  const marked = new Marked({
    gfm: true,
    breaks: false,
    renderer: {
      html({ text }: Tokens.HTML | Tokens.Tag) {
        return escapeHtml(text);
      },
      code({ text, lang }: Tokens.Code) {
        if (opts.offline) return `<pre><code>${escapeHtml(text)}</code></pre>\n`;
        const { html, language } = highlight(text, lang);
        const label = language ? `<span class="code-lang">${escapeHtml(language)}</span>` : "";
        const cls = language ? ` class="hljs language-${escapeHtml(language)}"` : ` class="hljs"`;
        return `<div class="code${language ? " labelled" : ""}">${label}<pre><code${cls}>${html}</code></pre></div>\n`;
      },
      heading(token: Tokens.Heading) {
        const { tokens, depth } = token;
        const inner = this.parser.parseInline(tokens);
        const section = headings.get(token);
        const id = section?.id ?? headingId(inner);
        if (section?.label) {
          const label = section.label + (section.occurrence ? " (" + section.occurrence + ")" : "");
          const link = `<a class="section-link" href="#${id}" aria-label="Link to ${escapeSectionLabel(label)}">#</a>`;
          return `<h${depth} id="${id}" tabindex="-1" aria-labelledby="title-${id}"><span id="title-${id}">${inner}</span>${link}</h${depth}>\n`;
        }
        return `<h${depth} id="${id}"><a class="anchor" href="#${id}" tabindex="-1" aria-hidden="true">#</a>${inner}</h${depth}>\n`;
      },
      table(token: Tokens.Table) {
        const cell = (c: Tokens.TableCell, tag: "th" | "td") => {
          const align = !c.align ? "" : opts.offline ? ` class="align-${c.align}"` : ` style="text-align:${c.align}"`;
          return `<${tag}${align}>${this.parser.parseInline(c.tokens)}</${tag}>`;
        };
        const head = `<tr>${token.header.map((c) => cell(c, "th")).join("")}</tr>`;
        const body = token.rows.map((row) => `<tr>${row.map((c) => cell(c, "td")).join("")}</tr>`).join("");
        return `<div class="table-wrap"><table><thead>${head}</thead>${body ? `<tbody>${body}</tbody>` : ""}</table></div>\n`;
      },
      checkbox({ checked }: Tokens.Checkbox) {
        return `<input type="checkbox" disabled${checked ? " checked" : ""}> `;
      },
      link({ href, title, tokens }: Tokens.Link) {
        const inner = this.parser.parseInline(tokens);
        const target = itemTarget(href);
        const offline = !collectingHeadings && opts.offline;
        if (offline && target) {
          const unavailable = (what: string) => `${inner} <span class="omitted">(${what} unavailable offline)</span>`;
          if (target.collection === "documents") {
            const file = offline.documents.get(target.id);
            if (!file) return unavailable("Document");
            if (target.revision && Number(target.revision) !== file.revision) return unavailable("Revision " + target.revision);
            return `<a href="${escapeHtml(file.path + target.suffix)}">${inner}</a>`;
          }
          const file = offline.requests.get(target.id);
          return file ? `<a href="${escapeHtml(file + target.suffix)}">${inner}</a>` : unavailable("Request");
        }
        // Only a local fragment may come directly from Markdown in a reading copy.
        if (offline && !href.startsWith("#")) return inner;
        const safe = target ? itemHref(target, opts) : safeHref(href);
        if (!safe) return inner;
        const external = /^(https?:|mailto:)/i.test(safe);
        const t = title ? ` title="${escapeHtml(title)}"` : "";
        const rel = external ? ` rel="noopener noreferrer nofollow" target="_blank"` : "";
        return `<a href="${escapeHtml(sectionLink(safe))}"${t}${rel}>${inner}</a>`;
      },
      image({ href, title, text }: Tokens.Image) {
        const ref = IMAGE_REF.exec(href.trim());
        if (ref) {
          const id = ref[1]!.toLowerCase();
          const t = title ? ` title="${escapeHtml(title)}"` : "";
          // Marked unescapes most brackets but keeps backslashes, backticks and escapes inside code spans.
          const alt = text.replace(/\\([\\[\]`])/g, "$1");
          if (opts.offline && !collectingHeadings) {
            const path = opts.offline.images.get(id);
            return path
              ? `<img src="${escapeHtml(path)}" alt="${escapeHtml(alt)}"${t} loading="lazy">`
              : `<span class="omitted">Image unavailable offline${alt ? " · " + escapeHtml(alt) : ""}</span>`;
          }
          if (!opts.imageBase) return escapeHtml(text ? `[image: ${text}]` : "[image]");
          const page = `${opts.imageBase}/${id}`;
          return `<a class="brain-image" href="${escapeHtml(page)}"><img src="${escapeHtml(`${page}/raw`)}" alt="${escapeHtml(alt)}"${t} loading="lazy"></a>`;
        }
        const safe = safeHref(href, { images: true });
        if (!safe) return escapeHtml(text ? `[image: ${text}]` : "[image]");
        if ((opts.blockExternalImages || opts.offline) && !collectingHeadings) {
          const label = text ? ` · <bdi>${escapeHtml(text)}</bdi>` : "";
          return `<span class="blocked-image">External image blocked${label}</span>`;
        }
        const t = title ? ` title="${escapeHtml(title)}"` : "";
        return `<img src="${escapeHtml(safe)}" alt="${escapeHtml(text)}"${t} loading="lazy" referrerpolicy="no-referrer">`;
      },
    },
  });
  if (starts) {
    // Observe each top-level block before Marked consumes it. Raw token text
    // can be merged or rewritten, and quotes and list items lex their own text.
    let length = 0;
    marked.use({ extensions: [{
      name: "sourcePosition", level: "block",
      tokenizer(source, tokens) {
        if (tokens === this.lexer.tokens) {
          length ||= source.length;
          starts[tokens.length] = length - source.length;
        }
        return undefined;
      },
    }] });
  }
  const tokens = marked.lexer(markdown);
  const parser = new Parser(marked.defaults);
  if (document) {
    // Collect targets before resolving links so a link can precede its heading.
    // Use the same inline renderer as before for stable IDs, plain text for the outline.
    const byLabel = new Map<string, DocumentSection[]>();
    // Code, literal HTML and alt text display ampersands verbatim, including "&amp;".
    const literal = ({ text }: { text: string }) => text.replaceAll("&", "&amp;");
    parser.textRenderer.codespan = literal;
    parser.textRenderer.html = literal;
    parser.textRenderer.image = literal;
    marked.walkTokens(tokens, token => {
      if (token.type !== "heading") return;
      const h = token as Tokens.Heading;
      const label = parser.parseInline(h.tokens, parser.textRenderer).replace(/\s+/g, " ").trim();
      const section = { id: headingId(parser.parseInline(h.tokens)), label, depth: h.depth };
      headings.set(h, section);
      const matches = byLabel.get(label) ?? [];
      matches.push(section);
      byLabel.set(label, matches);
    });
    for (const group of byLabel.values()) {
      if (group.length > 1) group.forEach((section, i) => { section.occurrence = `${i + 1} of ${group.length}`; });
    }
  }
  collectingHeadings = false;
  return { parser, tokens, headings };
}

export function renderDocument(markdown: string, opts: RenderOptions = {}) {
  const { parser, tokens, headings } = parseMarkdown(markdown, opts, true);
  return { html: parser.parse(tokens), sections: [...headings.values()].filter(h => h.label) };
}

/** Include every heading anchor, even if its label is empty in the outline. */
export function documentHeadingIds(markdown: string, opts: RenderOptions): Set<string> {
  const { headings } = parseMarkdown(markdown, opts, true);
  return new Set(Array.from(headings.values(), section => section.id));
}

export function renderMarkdown(markdown: string, opts: RenderOptions = {}): string {
  const { parser, tokens } = parseMarkdown(markdown, opts, false);
  return parser.parse(tokens);
}

/** Section spans include the heading and all of its subsections. */
export function documentSections(markdown: string, opts: RenderOptions, bytes: number) {
  const starts: number[] = [];
  const { tokens, headings } = parseMarkdown(markdown, opts, true, starts);
  type Span = DocumentSection & { offset: number; endOffset: number };
  const sections: Span[] = [];
  const parents: Span[] = [];

  // Marked counts UTF-16 units after normalising CRLF and CR to LF. Walk the
  // source once, restoring each lost CR before counting the original bytes.
  const encoder = new TextEncoder();
  let previous = 0, offset = 0, skipped = 0, crlf = markdown.indexOf("\r\n");
  for (const [i, token] of tokens.entries()) {
    if (token.type !== "heading") continue;
    const heading = headings.get(token as Tokens.Heading)!;
    const start = starts[i]!;
    while (crlf !== -1 && crlf < start + skipped) {
      skipped++;
      crlf = markdown.indexOf("\r\n", crlf + 2);
    }
    offset += encoder.encode(markdown.slice(previous, start + skipped)).length;
    previous = start + skipped;
    while (parents.length && parents.at(-1)!.depth >= heading.depth) parents.pop()!.endOffset = offset;
    if (heading.label) {
      const span = { ...heading, offset, endOffset: bytes };
      parents.push(span);
      sections.push(span);
    }
  }
  return sections;
}
