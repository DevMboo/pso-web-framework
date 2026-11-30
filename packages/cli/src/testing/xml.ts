// A small, bounded XML reader for the structured reports native runners write (JUnit XML, TRX, JaCoCo, Cobertura, Clover). It understands
// elements, attributes, text, CDATA, comments and the five predefined entities plus numeric references. It never resolves a DOCTYPE or an
// external entity (no XXE): a DOCTYPE is skipped, unknown entities are kept as text.

export interface XmlNode { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string }

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s: string): string => s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e: string) => {
  if (e[0] === "#") { const n = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m; }
  return ENT[e] ?? m;
});

export function parseXml(src: string, o: { maxBytes?: number; maxNodes?: number } = {}): XmlNode {
  if (src.length > (o.maxBytes ?? 64 * 1024 * 1024)) throw new Error(`the XML report is larger than ${(o.maxBytes ?? 64 * 1024 * 1024) >> 20} MB`);
  const maxNodes = o.maxNodes ?? 2_000_000;
  const root: XmlNode = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0, nodes = 0;
  const top = () => stack[stack.length - 1]!;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) { top().text += decode(src.slice(i)); break; }
    if (lt > i) top().text += decode(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) { const e = src.indexOf("-->", lt + 4); i = e < 0 ? src.length : e + 3; continue; }
    if (src.startsWith("<![CDATA[", lt)) { const e = src.indexOf("]]>", lt + 9); top().text += src.slice(lt + 9, e < 0 ? src.length : e); i = e < 0 ? src.length : e + 3; continue; }
    if (src.startsWith("<?", lt)) { const e = src.indexOf("?>", lt + 2); i = e < 0 ? src.length : e + 2; continue; }
    if (src.startsWith("<!", lt)) { // DOCTYPE (with an optional internal subset): skipped, never interpreted
      let depth = 0, j = lt + 2;
      for (; j < src.length; j++) { const c = src[j]; if (c === "[") depth++; else if (c === "]") depth--; else if (c === ">" && depth <= 0) break; }
      i = j + 1; continue;
    }
    if (src[lt + 1] === "/") {
      const gt = src.indexOf(">", lt); const name = src.slice(lt + 2, gt).trim();
      while (stack.length > 1 && top().name !== name) stack.pop();
      if (stack.length > 1) stack.pop();
      i = gt < 0 ? src.length : gt + 1; continue;
    }
    // start tag: scan to the closing '>' outside quoted attribute values
    let j = lt + 1, q = "";
    for (; j < src.length; j++) { const c = src[j]; if (q) { if (c === q) q = ""; } else if (c === '"' || c === "'") q = c; else if (c === ">") break; }
    const body = src.slice(lt + 1, j); const self = body.endsWith("/");
    const inner = self ? body.slice(0, -1) : body;
    const m = /^([^\s/>]+)/.exec(inner); if (!m) { i = j + 1; continue; }
    const node: XmlNode = { name: m[1]!, attrs: {}, children: [], text: "" };
    for (const a of inner.slice(m[1]!.length).matchAll(/([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) node.attrs[a[1]!] = decode(a[3] ?? a[4] ?? "");
    if (++nodes > maxNodes) throw new Error("the XML report has too many elements");
    top().children.push(node);
    if (!self) stack.push(node);
    i = j + 1;
  }
  return root;
}

/** Local name without a namespace prefix. */
export const local = (n: XmlNode): string => n.name.replace(/^.*:/, "");
export const kids = (n: XmlNode, name: string): XmlNode[] => n.children.filter((c) => local(c) === name);
export const kid = (n: XmlNode, name: string): XmlNode | undefined => n.children.find((c) => local(c) === name);
export function* descendants(n: XmlNode, name: string): Generator<XmlNode> { for (const c of n.children) { if (local(c) === name) yield c; yield* descendants(c, name); } }
export const textOf = (n: XmlNode | undefined): string => (n ? (n.text + n.children.map(textOf).join("")).trim() : "");

export function escapeXml(s: string): string {
  // characters XML 1.0 cannot carry at all are dropped
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
