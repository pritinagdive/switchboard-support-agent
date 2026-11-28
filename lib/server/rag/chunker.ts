// Structure-aware chunking for policy documents.
//
// Policies are written as "title > section > paragraphs", and support questions
// almost always target one rule inside one section. So we:
//   1. split on H2/H3 headings (a section is the natural retrieval unit),
//   2. prepend a breadcrumb header ("Refund Policy › Pro annual refunds") so the
//      chunk carries its own context into both the embedding and the prompt,
//   3. split oversized sections on paragraph boundaries with a one-paragraph
//      overlap, and merge tiny sections into their neighbour,
//   4. keep tier metadata on every chunk so retrieval can filter by entitlement.

export interface DocMeta {
  docId: string;
  title: string;
  tier: string; // all | starter | pro | enterprise
  updated: string;
}

export interface Chunk {
  id: string; // docId#n
  docId: string;
  title: string;
  section: string;
  tier: string;
  updated: string;
  content: string; // breadcrumb + body (what gets embedded and shown to the LLM)
  body: string;
  tokens: number;
}

const MAX_TOKENS = 220;
const MIN_TOKENS = 40;

export const approxTokens = (s: string) => Math.ceil(s.split(/\s+/).filter(Boolean).length * 1.33);

export function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { meta: {}, body: raw };
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { meta, body: raw.slice(m[0].length) };
}

export function chunkDocument(docId: string, raw: string): Chunk[] {
  const { meta, body } = parseFrontmatter(raw);
  const doc: DocMeta = {
    docId,
    title: meta.title || docId,
    tier: meta.tier || "all",
    updated: meta.updated || "",
  };

  // 1. sections
  type Section = { heading: string; paras: string[] };
  const sections: Section[] = [];
  let current: Section = { heading: "Overview", paras: [] };
  for (const block of body.split(/\n{2,}/)) {
    const text = block.trim();
    if (!text) continue;
    const h = text.match(/^(#{1,3})\s+(.*)$/m);
    if (h && text.startsWith("#")) {
      if (h[1].length === 1) continue; // H1 = doc title, already in meta
      if (current.paras.length) sections.push(current);
      current = { heading: h[2].trim(), paras: [] };
      const rest = text.slice(h[0].length).trim();
      if (rest) current.paras.push(rest);
    } else {
      current.paras.push(text.replace(/\n/g, " "));
    }
  }
  if (current.paras.length) sections.push(current);

  // 2. merge tiny sections forward
  const merged: Section[] = [];
  for (const s of sections) {
    const prev = merged[merged.length - 1];
    if (prev && approxTokens(prev.paras.join(" ")) < MIN_TOKENS) {
      prev.heading = `${prev.heading} / ${s.heading}`;
      prev.paras.push(...s.paras);
    } else merged.push({ ...s, paras: [...s.paras] });
  }

  // 3. split oversized sections with one-paragraph overlap
  const out: Chunk[] = [];
  for (const s of merged) {
    const windows: string[][] = [];
    let win: string[] = [];
    for (const p of s.paras) {
      if (win.length && approxTokens([...win, p].join(" ")) > MAX_TOKENS) {
        windows.push(win);
        win = [win[win.length - 1]]; // overlap
      }
      win.push(p);
    }
    if (win.length) windows.push(win);

    windows.forEach((w, i) => {
      const section = windows.length > 1 ? `${s.heading} (${i + 1}/${windows.length})` : s.heading;
      const bodyText = w.join("\n\n");
      const content = `${doc.title} › ${s.heading}\n${bodyText}`;
      out.push({
        id: `${docId}#${out.length + 1}`,
        docId,
        title: doc.title,
        section,
        tier: doc.tier,
        updated: doc.updated,
        content,
        body: bodyText,
        tokens: approxTokens(content),
      });
    });
  }
  return out;
}
