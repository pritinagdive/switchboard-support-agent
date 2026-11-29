// Splits streaming reply text into chunks to speak. Complete sentences go out as
// soon as they arrive. With a neural voice (which takes time per chunk) the FIRST
// chunk of a reply is cut short so audio starts sooner: at its first clause (≥ 4
// words), or else after ~8 words at a word boundary (never inside an amount).
// Very long run-ons are cut at a comma so a chunk never grows unbounded.

// at least ~12 characters, so a tiny sentence ("Done.") rides along with the next one
const SENTENCE = /^([\s\S]{11,}?[.!?])(\s+)([\s\S]*)$/;
const CLAUSE = /^((?:\S+\s+){3,}?\S*[,;:—])(\s+)([\s\S]*)$/;
// 8 words, ending on a plain word (not a number/amount, not a dangling "a"/"the")
const OPENER = /^((?:\S+\s+){7}(?![\d$£])[A-Za-z'’]{3,})(\s+)([\s\S]*)$/;

export function takeSpeechChunks(buf: string, state: { first: boolean; neural: boolean }) {
  const chunks: string[] = [];
  let rest = buf;
  let first = state.first;
  for (;;) {
    const s = rest.match(SENTENCE);
    const c = first && state.neural ? rest.match(CLAUSE) ?? rest.match(OPENER) : null;
    // prefer whichever boundary comes first
    if (s && (!c || s[1].length <= c[1].length)) {
      chunks.push(s[1]);
      rest = s[3];
    } else if (c) {
      chunks.push(c[1]);
      rest = c[3];
    } else if (rest.length > 220) {
      const cut = rest.lastIndexOf(",", 200);
      const at = cut > 60 ? cut + 1 : 200;
      chunks.push(rest.slice(0, at));
      rest = rest.slice(at);
    } else break;
    first = false;
  }
  return { chunks, rest, first };
}
