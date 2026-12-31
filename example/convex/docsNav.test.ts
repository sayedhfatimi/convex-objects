/// <reference types="vite/client" />
import { expect, test } from "vitest";

/**
 * docs/nav.json gives each docs page its title and place in the docs site's
 * sidebar, keyed by the page's path under docs/. The site is built from the
 * released tag and fails on a page that has no entry, so a new page and its
 * entry belong in the same change.
 */

const nav = JSON.parse(
  Object.values(
    import.meta.glob("../../docs/nav.json", {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  )[0] as string,
) as Record<string, { title?: unknown; weight?: unknown }>;

// docs/README.md is GitHub's index and docs/brand/ holds the logos: neither is a page of the site
const pages = Object.keys(import.meta.glob("../../docs/**/*.md"))
  .map((path) => path.replace("../../docs/", ""))
  .filter((path) => path !== "README.md" && !path.startsWith("brand/"));

test("every docs page has an entry in docs/nav.json, and every entry has a page", () => {
  expect(pages).toContain("get-started/README.md");
  expect(Object.keys(nav).sort()).toEqual(pages.sort());
});

test("every entry in docs/nav.json has a title and a weight", () => {
  for (const [page, { title, weight }] of Object.entries(nav)) {
    expect(title, `${page}: title`).toEqual(expect.stringMatching(/\S/));
    expect(weight, `${page}: weight`).toEqual(expect.any(Number));
  }
});

test("pages directly in docs/ are next to each other in the sidebar, before the changelog", () => {
  // llms.txt starts a new group wherever the folder changes, and the site puts the changelog at 1000
  const entries = Object.entries(nav) as [string, { weight: number }][];
  for (const [page, { weight }] of entries) {
    expect(weight, `${page}: weight`).toBeGreaterThan(0);
    expect(weight, `${page}: weight`).toBeLessThan(1000);
  }
  const inOrder = entries
    .sort(([, a], [, b]) => a.weight - b.weight)
    .map(([page]) => page);
  const topLevel = inOrder.filter((page) => !page.includes("/"));
  const first = inOrder.indexOf(topLevel[0] as string);
  expect(inOrder.slice(first, first + topLevel.length)).toEqual(topLevel);
});
