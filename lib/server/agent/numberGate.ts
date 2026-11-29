// Numeric grounding gate.
//
// Amounts, percentages, dates and limits are the claims that hurt most when an LLM
// gets them wrong, and in a streaming UI (or a voice call) a post-hoc judge is too
// late: the customer has already read or heard the number. So every sentence that
// contains a figure is held back until each figure in it is found in the evidence
// the agent actually had at that moment (tool outputs, retrieved policy text,
// verified account facts, the caller's own words). Text without figures streams
// word by word as before; a sentence with an unverifiable figure is never shown or
// spoken — its unsent remainder is replaced and the turn is flagged for a human.

export interface GateResult {
  ok: boolean;
  unverified: string[];
}

const NUMBER = /(?<![A-Za-z\d])\$?\d[\d,]*(?:\.\d+)?%?(?![A-Za-z\d])/g;
const SENTENCE_END = /^([\s\S]*?(?:[.!?](?=\s)|\n))(\s*)/;

export const WITHHELD_TEXT = "— that's a figure I want a specialist to confirm before I quote it.";

const toNumber = (raw: string) => Number(raw.replace(/[$,%]/g, ""));

/** Figures a sentence asserts (citation tags and list markers removed; tiny counts ignored). */
export function figuresIn(sentence: string): string[] {
  const s = sentence
    .replace(/\[S\d+\]/g, "")
    .replace(/^\s*\d+[.)]\s+/gm, "")
    // format descriptors ("4-digit PIN") describe a shape, not a fact to verify
    .replace(/\b\d+-(digit|character|letter)s?\b/gi, "");
  return (s.match(NUMBER) ?? []).filter((raw) => {
    const n = toNumber(raw);
    if (!Number.isFinite(n)) return false;
    const bare = !/[$%.]/.test(raw);
    return !(bare && n <= 3); // "1 ticket", "2 steps" carry no risk
  });
}

export function evidenceNumbers(evidence: string): number[] {
  return (evidence.match(NUMBER) ?? []).map(toNumber).filter(Number.isFinite);
}

/** A figure is grounded if it matches evidence exactly or within rounding (0.5%, or 1 cent). */
export function isGrounded(raw: string, evidence: number[]): boolean {
  const n = toNumber(raw);
  return evidence.some((e) => Math.abs(n - e) <= Math.max(0.01, 0.005 * Math.abs(e)));
}

export function checkSentence(sentence: string, evidence: string): GateResult {
  const figures = figuresIn(sentence);
  if (!figures.length) return { ok: true, unverified: [] };
  const ev = evidenceNumbers(evidence);
  const unverified = figures.filter((f) => !isGrounded(f, ev));
  return { ok: unverified.length === 0, unverified };
}

export class NumberGate {
  private buf = ""; // not yet emitted part of the current sentence
  private prefixEmitted = false; // part of the current sentence already went out (had no figures)
  readonly withheld: string[] = [];

  constructor(
    private evidence: () => string,
    private emit: (text: string) => void,
    private onWithheld?: (figures: string[], sentence: string) => void,
    /** applied to each released chunk before it's emitted (e.g. strip phantom citations) */
    private transform: (chunk: string) => string = (c) => c,
  ) {}

  push(text: string) {
    this.buf += text;
    let m: RegExpMatchArray | null;
    while ((m = this.buf.match(SENTENCE_END))) {
      const sentence = m[1] + m[2];
      this.buf = this.buf.slice(sentence.length);
      this.release(sentence);
    }
    // Stream the incomplete tail word by word while it has no figures. The word in
    // progress is always held, so "$" or "1,7…" never leak before the check.
    if (this.buf && !/\d/.test(this.buf)) {
      // keep the whitespace in front of the word in progress too, so a tag that
      // gets removed on release ("months [S9].") doesn't leave a stray space behind
      const cut = this.buf.search(/\s+\S*$/);
      if (cut > 0) {
        this.emit(this.buf.slice(0, cut));
        this.buf = this.buf.slice(cut);
        this.prefixEmitted = true;
      }
    }
  }

  /** Check and release whatever is held (call before tools run and at end of turn). */
  flush() {
    if (this.buf) this.release(this.buf);
    this.buf = "";
  }

  /** Drop held text without emitting it (turn aborted). */
  discard() {
    this.buf = "";
    this.prefixEmitted = false;
  }

  private release(chunk: string) {
    chunk = this.transform(chunk);
    const r = checkSentence(chunk, this.evidence());
    if (r.ok) this.emit(chunk);
    else {
      this.withheld.push(...r.unverified);
      this.onWithheld?.(r.unverified, chunk);
      const trailing = chunk.match(/\s*$/)?.[0] || " ";
      this.emit((this.prefixEmitted ? "" : "One detail ") + WITHHELD_TEXT + trailing);
    }
    this.prefixEmitted = false;
  }
}
