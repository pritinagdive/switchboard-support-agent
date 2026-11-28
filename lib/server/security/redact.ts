// Secrets never leave the request that carried them.
//
// The support PIN (and anything that looks like a card number) is stripped from
// the caller's message before it is stored in session history, written to traces,
// or sent to any model. The PIN is kept only in turn-local memory so
// verify_identity can use it; the LLM sees "[PIN redacted]" and calls
// verify_identity with pin "PROVIDED", and the server substitutes the real value.

export interface Redacted {
  text: string;
  pin?: string;
  redactions: number;
}

const CARD = /\b(?:\d[ -]?){13,19}\b/g;
// a 4–6 digit run that is not part of a date, amount, time, decimal or longer number
const PIN_LIKE = /(?<![\d\-/:.,$])\b\d{4,6}\b(?![\-/:,]?\d|\.\d)/g;

export function redactSecrets(input: string): Redacted {
  let redactions = 0;
  let pin: string | undefined;
  let text = input.replace(CARD, () => {
    redactions++;
    return "[card number redacted]";
  });
  // Only treat digits as a PIN where credentials are plausibly being given:
  // the word PIN, an email address, or a message that is just the digits.
  const credentialContext = /\bpin\b|@/i.test(text) || /^\s*\d{4,6}\s*[.!]?\s*$/.test(text);
  if (credentialContext) {
    text = text.replace(PIN_LIKE, (m) => {
      pin ??= m;
      redactions++;
      return "[PIN redacted]";
    });
  }
  return { text, pin, redactions };
}

/** Explicit affirmation in the caller's own latest message (used to gate account actions). */
export const AFFIRMATIVE =
  /^\s*(yes|yeah|yep|yup|sure|confirm(ed)?|i confirm|go ahead|do it|please do|ok(ay)?|sounds good|that'?s (fine|right|correct)|correct|approved?)\b/i;

export const isAffirmative = (text: string | undefined) => !!text && AFFIRMATIVE.test(text);
