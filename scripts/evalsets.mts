// Retrieval eval sets.
// DEV_* may be used to tune weights, synonyms and thresholds.
// HOLD_* were written after tuning and must NEVER be used to tune anything.
export type Case = { q: string; doc?: string; tier?: string };

export const DEV_IN: Case[] = [
  { q: "Can I get a refund on my annual Pro plan?", doc: "refund-policy" },
  { q: "I was charged twice this month", doc: "refund-policy" },
  { q: "Is there a refund if I cancel Starter mid-month?", doc: "refund-policy" },
  { q: "What's the maximum refund an agent can approve?", doc: "refund-policy" },
  { q: "My card was declined, what happens now?", doc: "billing-and-invoices" },
  { q: "How long is the grace period when an account is past due?", doc: "billing-and-invoices" },
  { q: "Can I change the company name on an invoice?", doc: "billing-and-invoices" },
  { q: "Can we pay by bank transfer?", doc: "billing-and-invoices" },
  { q: "How do I cancel my monthly subscription?", doc: "cancellation-and-contracts" },
  { q: "How much notice do we need to give to not renew our enterprise contract?", doc: "cancellation-and-contracts" },
  { q: "What does in_notice contract status mean?", doc: "cancellation-and-contracts" },
  { q: "How are SLA service credits calculated?", doc: "sla-and-service-credits", tier: "enterprise" },
  { q: "What uptime do you guarantee?", doc: "sla-and-service-credits", tier: "enterprise" },
  { q: "I'm locked out, can you reset my 2FA?", doc: "account-security-and-mfa" },
  { q: "How do you verify my identity?", doc: "account-security-and-mfa" },
  { q: "How long do you keep data after we cancel?", doc: "data-export-and-retention" },
  { q: "How do I export all our documents?", doc: "data-export-and-retention" },
  { q: "How many seats can a Starter workspace have?", doc: "plans-and-tiers" },
  { q: "What's the price difference between Pro monthly and annual?", doc: "plans-and-tiers" },
  { q: "Do downgrades take effect immediately?", doc: "plans-and-tiers" },
  { q: "How do seat changes get billed on Pro?", doc: "guide-pro", tier: "pro" },
  { q: "Does Enterprise include SCIM provisioning?", doc: "guide-enterprise", tier: "enterprise" },
  { q: "When will I hear back after you escalate my ticket?", doc: "support-scope-and-escalation" },
  { q: "Where can I see if Kiln is down?", doc: "incidents-and-status" },
];

export const DEV_OUT: Case[] = [
  { q: "What is the capital of France?" },
  { q: "How do I bake sourdough bread?" },
  { q: "Write me a Python function to reverse a list" },
  { q: "What's the weather in Tokyo tomorrow?" },
  { q: "Who won the world cup in 2022?" },
  { q: "Can you recommend a good laptop?" },
  { q: "Translate 'good morning' into Spanish" },
  { q: "Does the editor have a dark mode?" },
  { q: "Help me write a cover letter" },
  { q: "What's the best pizza topping?" },
];

export const HOLD_IN: Case[] = [
  { q: "If I stop paying, when does my workspace become read-only?", doc: "billing-and-invoices" },
  { q: "Can I get my money back two weeks after the yearly renewal?", doc: "refund-policy" },
  { q: "Who approves a refund over three thousand dollars?", doc: "refund-policy" },
  { q: "Will deleted workspaces be recoverable after a month?", doc: "data-export-and-retention" },
  { q: "Do Starter customers get compensation for outages?", doc: "sla-and-service-credits" },
  { q: "How quickly does security respond to a hijacked account?", doc: "support-scope-and-escalation" },
  { q: "Our admin can't sign in through Okta anymore", doc: "account-security-and-mfa" },
  { q: "What's included if we buy the biggest plan?", doc: "guide-enterprise" },
  { q: "Can support lower our seat count mid-term on an annual plan?", doc: "guide-pro" },
  { q: "When is the post-mortem published after a major outage?", doc: "incidents-and-status" },
  { q: "Is VAT included in the price?", doc: "billing-and-invoices" },
  { q: "What happens to an Enterprise contract that wasn't renewed?", doc: "cancellation-and-contracts" },
];

export const HOLD_OUT: Case[] = [{ q: "Can I integrate Kiln with Salesforce?" }, { q: "Is my data stored in the EU?" }, { q: "Do you offer a student discount?" }, { q: "How do I write a SQL join?" }, { q: "What's your CEO's name?" }, { q: "Can you give me legal advice about my contract?" }];
