const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const code =
        body[1] === "x" || body[1] === "X"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return NAMED[body] ?? whole;
  });
}

/**
 * A reader for the flat XML S3 returns (no namespaces resolved, attributes
 * ignored, no nesting of a tag inside itself); not general XML.
 */

/** Inner text of every `<tag>…</tag>` in `xml`, undecoded, in order. */
export function xmlBlocks(xml: string, tag: string): string[] {
  const out: string[] = [];
  const open = new RegExp(`<${tag}(?:\\s[^>]*?)?(?<!/)>`, "g");
  const close = `</${tag}>`;
  for (let m = open.exec(xml); m !== null; m = open.exec(xml)) {
    const start = m.index + m[0].length;
    const end = xml.indexOf(close, start);
    if (end === -1) break;
    out.push(xml.slice(start, end));
    open.lastIndex = end + close.length;
  }
  return out;
}

/** Entity-decoded text of the first `<tag>` in `xml`, or `undefined` when absent. */
export function xmlText(xml: string, tag: string): string | undefined {
  const [first] = xmlBlocks(xml, tag);
  return first === undefined ? undefined : textOf(first);
}

/** Entity-decoded text of every `<tag>` in `xml`, in order (repeated tags, as in CORS rules). */
export function xmlTexts(xml: string, tag: string): string[] {
  return xmlBlocks(xml, tag).map(textOf);
}

function textOf(block: string): string {
  const cdata = /^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/.exec(block);
  return cdata ? (cdata[1] ?? "") : decodeEntities(block);
}
