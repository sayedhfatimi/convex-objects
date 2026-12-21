/// <reference types="vite/client" />
import { describe, expect, test } from "vitest";

const raw = (glob: Record<string, unknown>) => glob as Record<string, string>;

const docs = raw(
  import.meta.glob(["../../README.md", "../../docs/**/*.md"], {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);
const readmeSource = Object.values(
  raw(
    import.meta.glob("./readmeExamples.ts", {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  ),
)[0] as string;
/** Every file a reference page's ts blocks may be copied from (a glob of a file not written yet matches nothing). */
const referenceSources = Object.values(
  raw(
    import.meta.glob(
      [
        "./referenceSignatures.ts",
        "./readmeExamples.ts",
        "./guides/*.ts",
        "./testing.test.ts",
        "../../src/client/index.ts",
        "../../src/client/appStorage.ts",
        "../../src/shared/types.ts",
        "../../src/shared/validators.ts",
        "../../src/test.ts",
        "../../src/component/convex.config.ts",
        "../../src/react/index.ts",
        "../../src/react/upload.ts",
      ],
      { query: "?raw", import: "default", eager: true },
    ),
  ),
);
const guideSources = raw(
  import.meta.glob("./guides/*.ts", {
    query: "?raw",
    import: "default",
    eager: true,
  }),
);
/** Every file a tsx block may be copied from: the web example, type-checked by `tsc -p example/web`. */
const webSources = Object.values(
  raw(
    import.meta.glob(["../web/**/*.ts", "../web/**/*.tsx"], {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  ),
);

/** Guide doc name -> source file name under example/convex/guides. */
const guideMap: Record<string, string> = {
  "profile-pictures": "profilePictures",
  "video-uploads": "videoUploads",
  "worker-outputs": "workerOutputs",
};

const CONDENSED = "<!-- sample: condensed -->";
/** Condensed blocks across README.md and docs/**; update when one is added or removed. */
const CONDENSED_TOTAL = 6;

/** Repo-relative path of a glob key, e.g. docs/guides/video-uploads.md. */
const repoPath = (path: string) => path.replace(/^(\.\.\/)+/, "");

/** The source text a docs page's ts blocks are copied from, if it has one. */
function sourceFor(path: string): string | string[] | undefined {
  const rel = repoPath(path);
  if (/^docs\/reference\/[^/]+\.md$/.test(rel)) return referenceSources;
  const guide = rel.match(/^docs\/guides\/([^/]+)\.md$/);
  if (guide) {
    const name = guideMap[guide[1] as string];
    return name === undefined ? undefined : guideSources[`./guides/${name}.ts`];
  }
  return readmeSource;
}

/** Every block fenced with `lang`: its body, its opening fence line (1-based), and the line above it. */
function blocks(markdown: string, lang: "ts" | "tsx") {
  const found: { body: string; line: number; prev: string }[] = [];
  const fence = new RegExp(`^\`\`\`${lang}\\n([\\s\\S]*?)^\`\`\`$`, "gm");
  for (const m of markdown.matchAll(fence)) {
    const before = markdown.slice(0, m.index);
    const lines = before.split("\n");
    found.push({
      body: m[1] as string,
      line: lines.length,
      prev: lines[lines.length - 2] ?? "",
    });
  }
  return found;
}
const tsBlocks = (markdown: string) => blocks(markdown, "ts");

describe("documentation samples", () => {
  test("every docs ts block is copied verbatim from its source", () => {
    let checked = 0;
    const mismatched: string[] = [];
    for (const [path, text] of Object.entries(docs)) {
      const source = sourceFor(path);
      if (source === undefined) continue; // reported by the "has a source" test
      for (const block of tsBlocks(text)) {
        if (block.prev === CONDENSED) continue;
        checked++;
        const sources = Array.isArray(source) ? source : [source];
        if (!sources.some((s) => s.includes(block.body))) {
          mismatched.push(`${repoPath(path)}:${block.line}`);
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(220);
    expect(mismatched).toEqual([]);
  });

  test("every docs tsx block is copied verbatim from example/web", () => {
    let checked = 0;
    const mismatched: string[] = [];
    for (const [path, text] of Object.entries(docs)) {
      for (const block of blocks(text, "tsx")) {
        checked++;
        if (!webSources.some((s) => s.includes(block.body))) {
          mismatched.push(`${repoPath(path)}:${block.line}`);
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(10);
    expect(mismatched).toEqual([]);
  });

  test("every docs file with ts blocks has a source", () => {
    const unmapped = Object.entries(docs)
      .filter(
        ([path, text]) =>
          tsBlocks(text).length > 0 && sourceFor(path) === undefined,
      )
      .map(([path]) => repoPath(path));
    expect(unmapped).toEqual([]);
  });

  test("condensed markers", () => {
    let total = 0;
    const misplaced: string[] = [];
    for (const [path, text] of Object.entries(docs)) {
      const lines = text.split("\n");
      lines.forEach((l, i) => {
        if (l !== CONDENSED) return;
        total++;
        if (lines[i + 1] !== "```ts") {
          misplaced.push(`${repoPath(path)}:${i + 1}`);
        }
      });
    }
    expect(misplaced).toEqual([]);
    expect(total).toBe(CONDENSED_TOTAL);
  });
});
