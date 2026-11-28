// Small, dependency-free text normalisation shared by the local embedder,
// the in-memory BM25 index and the grounding/coverage checks.

const STOP = new Set(
  (
    "a an the and or but if then so of to in on at by for with from as is are was were be been being " +
    "it its this that these those i me my we our you your he she they them their his her do does did " +
    "can could would should will shall may might must have has had not no yes please hi hello hey thanks " +
    "thank what when where which who whom why how there here about into over under up down out just also " +
    "any all some get got want need like know tell let am im i'm ok okay good best great recommend"
  ).split(/\s+/),
);

// Domain synonyms: map colloquial support phrasing onto policy vocabulary.
const SYNONYMS: Record<string, string> = {
  money: "refund",
  reimburse: "refund",
  reimbursement: "refund",
  chargeback: "refund",
  terminate: "cancel",
  termination: "cancel",
  quit: "cancel",
  unsubscribe: "cancel",
  "2fa": "mfa",
  twofactor: "mfa",
  authenticator: "mfa",
  otp: "mfa",
  locked: "mfa",
  lockout: "mfa",
  outage: "uptime",
  downtime: "uptime",
  down: "uptime",
  sla: "uptime",
  charged: "charge",
  billed: "charge",
  bill: "invoice",
  receipt: "invoice",
  card: "payment",
  declined: "failed",
  overdue: "past_due",
  seat: "seats",
  user: "seats",
  users: "seats",
  licence: "seats",
  license: "seats",
  sso: "single",
  saml: "single",
  okta: "single",
  delete: "deletion",
  export: "export",
  plan: "tier",
  subscription: "tier",
  upgrade: "upgrades",
  downgrade: "downgrades",
  credit: "credits",
  human: "escalate",
  agent: "escalate",
  manager: "escalate",
  twice: "duplicate",
  double: "duplicate",
  maximum: "limit",
  max: "limit",
  cap: "limit",
  guarantee: "commitment",
  guaranteed: "commitment",
  promise: "commitment",
  approve: "approval",
  approved: "approval",
  keep: "retain",
  kept: "retain",
  status: "status",
  notice: "notice",
};

export function stem(w: string): string {
  if (w.length <= 4) return w;
  return w
    .replace(/(ies)$/, "y")
    .replace(/(sses)$/, "ss")
    .replace(/([^s])s$/, "$1")
    .replace(/(ing|edly|ed|ly)$/, "")
    .replace(/(ation)$/, "ate");
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9_$%.\s-]/g, " ")
    .split(/[\s-]+/)
    .map((t) => t.replace(/^[.]+|[.]+$/g, ""))
    .filter(Boolean);
}

/** content terms: tokenised, stop-word filtered, synonym-mapped, stemmed */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const t of tokenize(text)) {
    if (STOP.has(t) || t.length < 2) continue;
    const mapped = SYNONYMS[t] ?? t;
    out.push(stem(mapped));
  }
  return out;
}

export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export const cosine = (a: number[], b: number[]) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s; // vectors are L2-normalised
};
