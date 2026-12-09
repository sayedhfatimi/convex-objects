/// <reference types="vite/client" />
import { describe, expect, test } from "vitest";
import {
  CONTEXTS,
  OBJECTS_MEMBERS,
  OPTIONS,
  STORE_FIELDS,
} from "./referenceNames";

const raw = (glob: Record<string, unknown>) => glob as Record<string, string>;
const load = (glob: Record<string, unknown>) => Object.values(raw(glob));

const sources = raw(
  import.meta.glob(
    [
      "../../src/client/index.ts",
      "../../src/react/index.ts",
      "../../src/test.ts",
      "../../src/component/_generated/component.ts",
      "../../src/component/convex.config.ts",
    ],
    { query: "?raw", import: "default", eager: true },
  ),
);
const sourceOf = (repoPath: string) => {
  const text = sources[`../../${repoPath}`];
  if (text === undefined) throw new Error(`${repoPath} was not loaded`);
  return text;
};
const packageJson = JSON.parse(
  load(
    import.meta.glob("../../package.json", {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  )[0] as string,
) as { exports: Record<string, unknown> };
const referencePages = raw(
  import.meta.glob("../../docs/reference/*.md", {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);

/** package.json `exports` subpath -> the source file that defines its exports. */
const ENTRY_SOURCES: Record<string, string> = {
  ".": "src/client/index.ts",
  "./react": "src/react/index.ts",
  "./test": "src/test.ts",
  "./_generated/component.js": "src/component/_generated/component.ts",
  "./convex.config": "src/component/convex.config.ts",
  "./convex.config.js": "src/component/convex.config.ts",
};

/** What a default export is called in the reference. */
const DEFAULT_HEADINGS: Record<string, string> = {
  "./convex.config": "convex.config",
  "./convex.config.js": "convex.config",
  "./test": "default",
};

/** Names in one `{ a, type B, c as d }` list, taking the exported name. */
function listNames(list: string): string[] {
  return list
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "")
    .map((item) => {
      const exported = item.split(/\s+as\s+/).pop() as string;
      return exported.replace(/^type\s+/, "").trim();
    });
}

/** The names a module exports; throws on a form it does not understand. */
function exportNames(source: string): string[] {
  const names: string[] = [];
  for (const m of source.matchAll(/^export\b.*$/gm)) {
    const line = m[0];
    const at = m.index as number;
    if (/^export (?:type )?\{/.test(line)) {
      const end = source.indexOf("}", at);
      const open = source.indexOf("{", at);
      names.push(...listNames(source.slice(open + 1, end)));
    } else if (/^export default\b/.test(line)) {
      names.push("default");
    } else {
      const decl = line.match(
        /^export (?:declare )?(?:abstract )?(?:async )?(?:type|interface|class|function\*?|const|let|var|enum)\s+([A-Za-z_$][\w$]*)/,
      );
      if (decl === null) throw new Error(`unsupported export form: ${line}`);
      names.push(decl[1] as string);
    }
  }
  return names;
}

/** Every name the reference must document. */
function publicNames(): string[] {
  const names = new Set<string>();
  for (const [entry, path] of Object.entries(ENTRY_SOURCES)) {
    for (const name of exportNames(sourceOf(path))) {
      const heading = name === "default" ? DEFAULT_HEADINGS[entry] : name;
      if (heading === undefined) {
        throw new Error(
          `${entry} has a default export with no DEFAULT_HEADINGS`,
        );
      }
      names.add(heading);
    }
  }
  for (const m of OBJECTS_MEMBERS) names.add(m);
  for (const o of OPTIONS) names.add(o);
  for (const f of STORE_FIELDS) names.add(`stores.${f}`);
  return [...names].sort();
}

/** Every backticked `##` or `###` heading across docs/reference/*.md. */
function headings(): string[] {
  const found = new Set<string>();
  for (const text of Object.values(referencePages)) {
    for (const m of text.matchAll(/^#{2,3} `([^`]+)`$/gm)) {
      found.add(m[1] as string);
    }
  }
  return [...found].sort();
}

/** Stands for an interpolation in a template literal's text. */
const HOLE = "\u0000";

/** Words after which a `/` starts a regex literal, not a division. */
const REGEX_AFTER = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

/**
 * The source text of every string and template literal in TypeScript source,
 * in the order each literal ends, with comments skipped and each `${…}` of a
 * template replaced by HOLE. Escapes are kept as written. Throws when the
 * source ends inside a literal or comment, so a misread cannot pass silently.
 */
function literals(source: string): string[] {
  const out: string[] = [];
  // One frame per template whose `${` is open: its text so far and the brace
  // depth at which its interpolation closes.
  const templates: { text: string; depth: number }[] = [];
  let depth = 0;
  let i = 0;
  // What the last token was, to tell a regex literal from a division.
  let last: "start" | "word" | "keyword" | "close" | "punct" = "start";

  /** Reads template text from i to the closing backtick or the next `${`. */
  const templateText = (): { text: string; open: boolean } => {
    let text = "";
    while (i < source.length) {
      const c = source[i] as string;
      if (c === "\\") {
        text += source.slice(i, i + 2);
        i += 2;
      } else if (c === "`") {
        i++;
        return { text, open: false };
      } else if (c === "$" && source[i + 1] === "{") {
        i += 2;
        return { text, open: true };
      } else {
        text += c;
        i++;
      }
    }
    throw new Error("source ends inside a template literal");
  };

  /** Continues a template after its text was read: pushes it or opens `${`. */
  const afterText = (frame: { text: string; depth: number }, open: boolean) => {
    if (open) {
      depth++;
      frame.depth = depth;
      templates.push(frame);
    } else {
      out.push(frame.text);
    }
    last = "close";
  };

  while (i < source.length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (/\s/.test(c)) {
      i++;
    } else if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      i = end === -1 ? source.length : end;
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) throw new Error("source ends inside a block comment");
      i = end + 2;
    } else if (c === '"' || c === "'") {
      let text = "";
      i++;
      while (source[i] !== c) {
        if (i >= source.length || source[i] === "\n") {
          throw new Error("unterminated string literal");
        }
        const step = source[i] === "\\" ? 2 : 1;
        text += source.slice(i, i + step);
        i += step;
      }
      i++;
      out.push(text);
      last = "close";
    } else if (c === "`") {
      i++;
      const { text, open } = templateText();
      afterText({ text, depth: 0 }, open);
    } else if (c === "}" && templates[templates.length - 1]?.depth === depth) {
      const frame = templates.pop() as { text: string; depth: number };
      depth--;
      i++;
      const { text, open } = templateText();
      frame.text += HOLE + text;
      afterText(frame, open);
    } else if (c === "/" && (last === "close" || last === "word")) {
      i++;
      last = "punct";
    } else if (c === "/") {
      // A regex literal: up to the first unescaped `/` outside a class.
      i++;
      let inClass = false;
      while (inClass || source[i] !== "/") {
        if (i >= source.length || source[i] === "\n") {
          throw new Error("unterminated regex literal");
        }
        if (source[i] === "\\") i++;
        else if (source[i] === "[") inClass = true;
        else if (source[i] === "]") inClass = false;
        i++;
      }
      i++;
      while (/[a-z]/.test(source[i] ?? "")) i++;
      last = "close";
    } else if (/[\w$]/.test(c)) {
      let word = "";
      while (i < source.length && /[\w$]/.test(source[i] as string)) {
        word += source[i];
        i++;
      }
      last = REGEX_AFTER.has(word) ? "keyword" : "word";
    } else {
      if (c === "{") depth++;
      if (c === "}") depth--;
      last = c === ")" || c === "]" || c === "}" ? "close" : "punct";
      i++;
    }
  }
  if (templates.length > 0) {
    throw new Error("source ends inside a template interpolation");
  }
  return out;
}

/** Quotes shorter than this are short: they could match by accident. */
const SHORT_QUOTE = 16;

/**
 * Whether a reference quote is in the code. A quote must sit inside one
 * literal segment (between interpolations). A short quote must also start
 * its segment, so `more than` matches `more than ${MAX_TAGS} tags` but not
 * `is given more than once`, and `no such message` matches that whole
 * message but not `forward: no such message`.
 */
function quoteFound(quote: string, segments: string[]): boolean {
  return quote.length < SHORT_QUOTE
    ? segments.some((segment) => segment.startsWith(quote))
    : segments.some((segment) => segment.includes(quote));
}

describe("API reference coverage", () => {
  test("every package.json export subpath is mapped", () => {
    const subpaths = Object.keys(packageJson.exports).filter(
      (key) => key !== "./package.json",
    );
    expect(subpaths.filter((key) => !(key in ENTRY_SOURCES))).toEqual([]);
  });

  test("every public name has a reference heading", () => {
    const have = new Set(headings());
    const missing = publicNames().filter((name) => !have.has(name));
    expect(missing).toEqual([]);
  });

  test("every reference heading names something public", () => {
    const known = new Set(publicNames());
    expect(headings().filter((name) => !known.has(name))).toEqual([]);
  });

  test("the overview's context table matches the signatures", () => {
    const page = referencePages["../../docs/reference/README.md"] as string;
    const start = page.indexOf("## Which context each method takes");
    expect(start).toBeGreaterThan(-1);
    const end = page.indexOf("\n## ", start + 1);
    const section = page.slice(start, end === -1 ? undefined : end);
    const rows: Record<string, string> = {};
    for (const m of section.matchAll(/^\| `([^`]+)` +\| (.+?) +\|$/gm)) {
      rows[m[1] as string] = m[2] as string;
    }
    // CONTEXTS is pinned to the real signatures by the type assertions in
    // referenceNames.ts, so this ties the table to the code.
    expect(rows).toEqual(CONTEXTS);
  });

  test("every quoted error is in a string of src; a short one begins a message or follows an interpolation", () => {
    const files = Object.entries(
      raw(
        import.meta.glob(["../../src/**/*.ts", "!../../src/**/*.test.ts"], {
          query: "?raw",
          import: "default",
          eager: true,
        }),
      ),
    );
    // Only string and template literals count, so a comment (block, full-line
    // or trailing) or an identifier that mentions a message cannot satisfy
    // its quote, and a quote cannot span an interpolation.
    const segments = files.flatMap(([path, source]) => {
      try {
        return literals(source).flatMap((text) => text.split(HOLE));
      } catch (error) {
        throw new Error(`${path}: ${(error as Error).message}`);
      }
    });
    const quotes: string[] = [];
    const unquoted: string[] = [];
    for (const [page, text] of Object.entries(referencePages)) {
      const lines = text.split("\n");
      lines.forEach((line, i) => {
        if (!line.startsWith("**Errors:**")) return;
        for (const next of lines.slice(i + 1)) {
          if (next.startsWith("- ")) {
            const quote = next.match(/^- `([^`]+)`/);
            if (quote === null) unquoted.push(`${page}: ${next.slice(0, 60)}`);
            else quotes.push(quote[1] as string);
          } else if (next.trim() !== "" && !next.startsWith("  ")) {
            break;
          }
        }
      });
    }
    expect(quotes.length).toBeGreaterThan(0);
    expect(unquoted).toEqual([]);
    expect(quotes.filter((quote) => !quoteFound(quote, segments))).toEqual([]);
  });
});

describe("the error-quote check itself", () => {
  test("literals skips every kind of comment", () => {
    const source = [
      "/* block: no such message */",
      "// full line: no such message",
      'throw new Error("real"); // trailing: no such message',
      'const x = 1; /* inline: no such message */ const y = "b";',
    ].join("\n");
    expect(literals(source)).toEqual(["real", "b"]);
  });

  test("literals keeps // and /* inside strings and templates", () => {
    const source = [
      'const a = "https://example.com/*x*/";',
      "const b = 'it\\'s // fine';",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source as test data
      "const c = `${a} // still ${b}`;",
    ].join("\n");
    expect(literals(source)).toEqual([
      "https://example.com/*x*/",
      "it\\'s // fine",
      `${HOLE} // still ${HOLE}`,
    ]);
  });

  test("literals reads regex literals and division apart", () => {
    const source = [
      "const r = /[\"'`]\\/\\/x/g; // not a string",
      "const q = a / b / c;",
      'const s = (n) / 2 + "after";',
      "if (x) return /'/.test(y);",
    ].join("\n");
    expect(literals(source)).toEqual(["after"]);
  });

  test("literals reads nested templates and braces inside interpolations", () => {
    const source =
      // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source as test data
      "const t = `outer ${f({ a: `inner ${x}` })} end`; const u = 'z';";
    expect(literals(source)).toEqual([
      `inner ${HOLE}`,
      `outer ${HOLE} end`,
      "z",
    ]);
  });

  test("literals refuses source it cannot read to the end", () => {
    expect(() => literals('const a = "open')).toThrow();
    // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source as test data
    expect(() => literals("const a = `open ${b}")).toThrow();
  });

  test("a short quote must begin a message or follow an interpolation", () => {
    const segments = literals(
      [
        // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source as test data
        "throw new Error(`more than ${MAX} tags`);",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source as test data
        'throw new Error(`header "${name}" is given more than once`);',
        'throw new Error("forward: no such message");',
      ].join("\n"),
    ).flatMap((text) => text.split(HOLE));
    expect(quoteFound("more than", segments)).toBe(true);
    expect(quoteFound('" is given', segments)).toBe(true);
    expect(quoteFound("more than once", segments)).toBe(false);
    expect(quoteFound("no such message", segments)).toBe(false);
    expect(quoteFound("forward: no such message", segments)).toBe(true);
    expect(quoteFound("is given more than once", segments)).toBe(true);
  });
});

const linkingDocs = raw(
  import.meta.glob(["../../README.md", "../../docs/**/*.md"], {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);

/** GitHub's heading slug: lower-case, anything but letters, digits, `-` and `_` dropped, spaces to `-`. */
function slug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9_\- ]/g, "")
    .replace(/ /g, "-");
}

/** Resolve `target` against the directory of `from` (both `../../`-rooted glob keys). */
function resolveLink(from: string, target: string): string {
  const parts = from.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  return parts.join("/");
}

/**
 * The slugs a link may target in a page, outside code fences; a repeated heading gets `-1`, `-2` ...
 * as on GitHub. The page's `# title` counts towards those suffixes but is not a target: a link to it
 * lands at the top of the page, never on an entry, and the docs site gives the title no id at all.
 */
function headingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const seen = new Map<string, number>();
  const prose = markdown.replace(/^```[\s\S]*?^```$/gm, "");
  let title = true;
  for (const m of prose.matchAll(/^(#{1,6}) +(.+?) *#*$/gm)) {
    const base = slug(m[2] as string);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    if (title && m[1] === "#") {
      title = false;
      continue;
    }
    title = false;
    slugs.add(n === 0 ? base : `${base}-${n}`);
  }
  return slugs;
}

describe("links into the API reference", () => {
  const slugsByPage = new Map<string, Set<string>>();
  for (const [path, text] of Object.entries(linkingDocs)) {
    slugsByPage.set(path, headingSlugs(text));
  }

  test("every reference link names an existing page and heading", () => {
    let checked = 0;
    const broken: string[] = [];
    for (const [path, text] of Object.entries(linkingDocs)) {
      for (const m of text.matchAll(
        /\]\(((?:\.\.?\/)*(?:[\w-]+\/)*reference\/[\w-]+\.md)#([^)\s]*)\)/g,
      )) {
        checked++;
        const page = resolveLink(path, m[1] as string);
        const slugs = slugsByPage.get(page);
        if (slugs === undefined) {
          broken.push(`${path}: no page ${m[1]}`);
        } else if (!slugs.has(m[2] as string)) {
          broken.push(`${path}: no heading for #${m[2]} in ${m[1]}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(broken).toEqual([]);
  });

  test("every anchored link inside the reference names an existing heading", () => {
    let checked = 0;
    const broken: string[] = [];
    for (const [path, text] of Object.entries(referencePages)) {
      // Links in code fences and inline code are not links.
      const prose = text
        .replace(/^```[\s\S]*?^```$/gm, "")
        .replace(/`[^`\n]*`/g, "``");
      for (const m of prose.matchAll(/\]\(([^)#\s]*)#([^)\s]*)\)/g)) {
        const target = m[1] as string;
        if (/^[a-z]+:/.test(target)) continue;
        checked++;
        const page = target === "" ? path : resolveLink(path, target);
        const slugs = slugsByPage.get(page);
        if (slugs === undefined) {
          broken.push(`${path}: no page ${target}`);
        } else if (!slugs.has(m[2] as string)) {
          broken.push(`${path}: no heading for #${m[2]} in ${target || path}`);
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(415);
    expect(broken).toEqual([]);
  });
});
