/** Check the published instructions offline, with no running server or credentials. */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import GithubSlugger from "github-slugger";
import jsonc, { type ParseError } from "jsonc-parser";
import { marked, type Token } from "marked";
import { parse as parseYaml } from "yaml";

function inlineText(tokens: Token[]): string {
  return tokens.map((token) => {
    if (token.type === "html") return "";
    if ("tokens" in token && token.tokens) return inlineText(token.tokens);
    return "text" in token ? token.text : token.raw;
  }).join("");
}

function settings(rootDir: string, read: (file: string) => string) {
  const names = new Set<string>();
  const config = read("src/core/instance.ts").match(/interface InstanceConfig\s*\{([\s\S]*?)\n\}/)?.[1];
  if (!config) throw new Error("Could not read InstanceConfig.");
  for (const match of config.matchAll(/^\s*([A-Z][A-Z0-9_]*)\??\s*:/gm)) names.add(match[1]!);
  for (const match of read(".env.example").matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*)=/gm)) names.add(match[1]!);
  const compose = parseYaml(read("compose.yaml")).services.agentbrain.environment;
  for (const key of Array.isArray(compose) ? compose : Object.keys(compose)) names.add(key.split("=")[0]);
  for (const dir of ["src/node", "src/channel"]) {
    for (const file of readdirSync(join(rootDir, dir), { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts")) continue;
      for (const match of read(join(dir, file)).matchAll(/\benv(?:\.|\[["'])([A-Z][A-Z0-9_]*)\b/g)) names.add(match[1]!);
    }
  }
  return names;
}

export type DocLink = { file: string; href: string };

export function inspectDocs(directory: string) {
  const root = realpathSync(directory);
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const errors: string[] = [];
  const known = settings(root, read);
  const documented = new Set<string>();
  const scripts = JSON.parse(read("package.json")).scripts;
  const headings = new Map<string, Set<string>>();
  const links: DocLink[] = [];
  const external: DocLink[] = [];

  function scan(file: string, anchorsOnly = false) {
    const source = read(file);
    const slugger = new GithubSlugger();
    const ids = new Set<string>();
    headings.set(file, ids);
    if (!anchorsOnly) {
      for (const match of source.matchAll(/\bnpm run(?:-script)?[ \t]+([\w:-]+(?:\.[\w:-]+)*)/g)) {
        if (!Object.hasOwn(scripts, match[1]!)) errors.push(`${file}: unknown npm script ${match[1]}`);
      }
    }
    marked.walkTokens(marked.lexer(source), (token) => {
      if (token.type === "heading") ids.add(slugger.slug(token.tokens ? inlineText(token.tokens) : token.text));
      if (token.type === "html") {
        for (const m of token.raw.matchAll(/<(?:a|h[1-6])\s+[^>]*?\b(?:name|id)=["']([^"']+)["']/gi)) ids.add(m[1]!);
        if (!anchorsOnly) {
          for (const m of token.raw.matchAll(/<(?:a|img)\s+[^>]*?\b(?:href|src)=["']([^"']+)["']/gi)) links.push({ file, href: m[1]! });
        }
      }
      if (anchorsOnly) return;
      if (token.type === "link" || token.type === "image") links.push({ file, href: token.href });
      if (token.type === "table" && /^(?:environment )?variable$/i.test(token.header[0]?.text.trim())) {
        for (const row of token.rows) {
          const variable = inlineText(row[0]!.tokens).trim();
          documented.add(variable);
          if (!known.has(variable)) errors.push(`${file}: unknown environment variable ${variable}`);
        }
      }
      if (token.type === "code") {
        const lang = token.lang?.split(/\s+/)[0]?.toLowerCase();
        if (lang !== "json" && lang !== "jsonc") return;
        const issues: ParseError[] = [];
        jsonc.parse(token.text, issues, { disallowComments: lang === "json", allowTrailingComma: lang === "jsonc" });
        if (issues.length) {
          const first = issues[0]!;
          const line = token.text.slice(0, first.offset).split("\n").length;
          errors.push(`${file}: invalid ${lang} block at line ${line} of the example (${jsonc.printParseErrorCode(first.error)})`);
        }
      }
    });
  }

  scan("README.md");
  for (const path of readdirSync(join(root, "docs"), { recursive: true, encoding: "utf8" })) {
    if (path.endsWith(".md")) scan(join("docs", path));
  }
  for (const name of known) if (!documented.has(name)) errors.push(`Missing environment variable in docs tables: ${name}`);

  for (const { file, href } of links) {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) {
      if (!/^mailto:/i.test(href)) external.push({ file, href });
      continue;
    }
    try {
      const [url, fragment] = href.split("#");
      const path = decodeURIComponent(url!.split("?")[0]!);
      const absolute = !path ? join(root, file) : resolve(root, dirname(file), path);
      const inside = (location: string) => location === root || location.startsWith(root + sep);
      if (!inside(absolute) || !existsSync(absolute) || !inside(realpathSync(absolute))) {
        errors.push(`${file}: missing local target ${href}`);
        continue;
      }
      if (!fragment) continue;
      const target = relative(root, statSync(absolute).isDirectory() ? join(absolute, "README.md") : absolute);
      if (!headings.has(target) && target.endsWith(".md") && existsSync(join(root, target))) scan(target, true);
      if (!headings.get(target)?.has(decodeURIComponent(fragment))) errors.push(`${file}: missing heading for ${href}`);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      errors.push(`${file}: invalid escape in ${href}`);
    }
  }
  return { errors, external };
}

export function checkDocs(directory: string): string[] {
  return inspectDocs(directory).errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = checkDocs(process.cwd());
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("Documentation links, examples, npm scripts and environment tables passed.");
  }
}
