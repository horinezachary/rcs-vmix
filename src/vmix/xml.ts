// A small XML reader for the vMix API document. vMix's XML is plain: elements, attributes, text and the
// five standard entities, sometimes after an <?xml ?> declaration. No DTDs, namespaces or CDATA are
// expected, but CDATA and comments are skipped safely if they turn up. The module has no dependencies, so
// this stands in for an XML library.

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  /** Text directly inside this element (not its children's), entities decoded. */
  text: string;
}

export class XmlError extends Error {}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decode(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

export function encode(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const NAME = /[A-Za-z_][\w.:-]*/y;
const ATTR = /\s*([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/y;

/** Parses one XML document and returns its root element. Throws XmlError on anything malformed. */
export function parseXml(src: string): XmlNode {
  let i = 0;
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;

  const fail = (why: string): never => {
    throw new XmlError(`${why} at ${i}`);
  };

  while (i < src.length) {
    const lt = src.indexOf('<', i);
    const textEnd = lt < 0 ? src.length : lt;
    if (textEnd > i) {
      const top = stack.at(-1);
      if (top) top.text += decode(src.slice(i, textEnd));
      else if (src.slice(i, textEnd).trim()) fail('text outside the root');
    }
    if (lt < 0) break;
    i = lt;
    if (src.startsWith('<?', i)) {
      const end = src.indexOf('?>', i);
      if (end < 0) fail('unclosed declaration');
      i = end + 2;
      continue;
    }
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i);
      if (end < 0) fail('unclosed comment');
      i = end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', i)) {
      const end = src.indexOf(']]>', i);
      if (end < 0) fail('unclosed CDATA');
      const top = stack.at(-1);
      if (top) top.text += src.slice(i + 9, end);
      i = end + 3;
      continue;
    }
    if (src.startsWith('<!', i)) {
      const end = src.indexOf('>', i);
      if (end < 0) fail('unclosed declaration');
      i = end + 1;
      continue;
    }
    if (src.startsWith('</', i)) {
      NAME.lastIndex = i + 2;
      const m = NAME.exec(src);
      if (!m) fail('bad closing tag');
      const name = m![0];
      const end = src.indexOf('>', NAME.lastIndex);
      if (end < 0) fail('unclosed closing tag');
      const top = stack.pop();
      if (!top || top.name !== name) fail(`unexpected </${name}>`);
      i = end + 1;
      if (!stack.length) root = top!;
      continue;
    }
    NAME.lastIndex = i + 1;
    const m = NAME.exec(src);
    if (!m) fail('bad tag');
    const node: XmlNode = { name: m![0], attrs: {}, children: [], text: '' };
    i = NAME.lastIndex;
    for (;;) {
      ATTR.lastIndex = i;
      const a = ATTR.exec(src);
      if (!a) break;
      node.attrs[a[1]!] = decode(a[3] ?? a[4] ?? '');
      i = ATTR.lastIndex;
    }
    while (src[i] === ' ' || src[i] === '\n' || src[i] === '\r' || src[i] === '\t') i++;
    const parent = stack.at(-1);
    if (!parent && root) fail('a second root element');
    parent?.children.push(node);
    if (src.startsWith('/>', i)) {
      i += 2;
      if (!parent) root = node;
      continue;
    }
    if (src[i] !== '>') fail('bad tag');
    i++;
    stack.push(node);
  }
  if (stack.length) fail(`unclosed <${stack.at(-1)!.name}>`);
  if (!root) fail('no root element');
  return root!;
}

export const child = (n: XmlNode | undefined, name: string): XmlNode | undefined => n?.children.find((c) => c.name === name);
export const children = (n: XmlNode | undefined, name: string): XmlNode[] => n?.children.filter((c) => c.name === name) ?? [];
