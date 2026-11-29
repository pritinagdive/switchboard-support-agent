# Switchboard: a customer support agent for chat and live voice

Switchboard is the support desk for **Kiln Workspace**, a fictional SaaS product. Callers can type or talk. Either way they reach the same agent, and it keeps the same memory. The agent answers from policy documents and cites its sources. It checks who the caller is, their plan and their contract before it touches an account. When it isn't sure, it hands off to a human. Every step can be inspected: prompts, tool calls, tokens, latency and cost.

**Live:** https://switchboard-support-agent.vercel.app

```
Next.js 16 (App Router) · TypeScript · DeepSeek v4.1 flash via OpenRouter, GPT-4o mini backup
Postgres + pgvector (Neon) · bge embeddings + cross-encoder rerank · SSE · Web Speech API voice · zero-key fallback engine
```

---

## What it does

| Requirement | How Switchboard does it |
|---|---|
| **Chat with live step status** | `POST /api/chat` streams typed `AgentEvent`s over SSE. The UI folds them into a *signal path* (Route → Retrieve → Tools → Compose → Verify), tool-call rows ("patch cords") with retries and timings, then tokens, citations and a grounding verdict. |
| **Real-time voice** | A Chat/Voice toggle switches to an oscilloscope deck showing the real mic waveform, the agent's real output waveform, and live interim transcripts (Web Speech). Replies are spoken by **Kokoro-82M running on our server** (`/api/tts`). The browser downloads no model; it receives finished audio clause by clause while tokens are still streaming. Six voices are available, and the browser's built-in voice fills in for any clip the server can't deliver. |
| **Interruption handling** | Barge-in uses mic energy (an adaptive threshold that has to hold for about 260 ms). When it fires, the app cancels TTS and aborts the fetch. The server sees the abort, cancels the Claude stream, and saves the partial reply flagged `interrupted`, so the next turn knows it was cut off. Space bar or the Stop button do the same. |
| **Observability drawer** | The "Instruments" drawer shows: a latency waterfall (LLM / retrieval / tool / guard spans, live while running), TTFT, tokens in/out/cached, estimated $ cost, the exact prompt sent (PINs masked), the adaptive-thinking summary, a retrieval table (dense/lexical/fused per chunk), and session p50/p95 latency. |
| **RAG + grounding** | Hybrid retrieval over pgvector + Postgres full-text, with tier-aware filtering. A calibrated confidence score decides whether to answer, answer with a caveat, or escalate. After each answer, a **second check** (Haiku judge, or a lexical/numeric check offline) can flag the answer and open a ticket. |
| **Multi-step tools** | 7 mock tools. The chain is `verify_identity → get_subscription → get_contract_status → get_tier_guide / search_policies → execute_action`, plus `escalate_to_human`. Preconditions and policy limits are enforced **in code**, not in the prompt. |
| **Resilience** | Tools get a timeout, then 3 retries with jittered backoff, then a circuit breaker. An LLM timeout, 429 or 5xx hands the *same turn* to a deterministic planner that uses the same tools and RAG. A fault-injection panel lets you trigger each failure. |
| **Shared memory** | One server-side session per caller, stored in Postgres JSONB. Chat and voice turns append to the same history and share verified identity. Verify by voice, then continue in chat without repeating yourself. The session survives reloads. |

---

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[Console<br/>ledger · signal path · cords]
    V[Voice deck<br/>Web Speech · AnalyserNode · speechSynthesis]
    I[Instruments drawer]
  end
  UI -- POST /api/chat --> SSE
  V -- utterance / abort on barge-in --> SSE
  SSE[[SSE stream<br/>AgentEvent frames]] --> UI & I
  subgraph Server["Next.js route handlers (Node runtime)"]
    O[Turn state machine<br/>orchestrator.ts]
    R[Router<br/>Haiku 5.5 · structured output]
    A[Agent loop<br/>Opus 5.5 · streaming tool use]
    F[Fallback planner<br/>deterministic]
    J[Grounding judge<br/>Haiku 5.5 / lexical]
    T[Tool registry<br/>zod-validated · resilient]
    M[(Session memory<br/>Postgres JSONB)]
  end
  O --> R --> A
  A -- timeout / 429 / 5xx --> F
  A & F --> T
  T --> RAG[Hybrid retriever]
  RAG --> PG[(pgvector + tsvector<br/>Neon Postgres)]
  T --> CRM[(Mock CRM / billing)]
  A & F --> J
  O <--> M
```

### One turn, as a state machine

```
ROUTE ──┬─ smalltalk / handoff / out_of_scope ───────────────────────────┐
        └─ policy / account ─► AGENT LOOP (Claude, ≤ 8 tool rounds)       │
                                 │  verify → subscription → contract       │
                                 │  → tier guide / policy search → action  │
                                 │  on timeout · 429 · 5xx ─► FALLBACK ────┤
                                 ▼                                         │
                               VERIFY (grounding judge) ◄──────────────────┘
                                 ▼
                         RESPOND  or  ESCALATE (ticket + summary)
```

I wrote a **custom state machine** instead of using LangGraph or Mastra. The graph is small and fixed. What I needed was fine control over streaming events, abort propagation and fallback in the middle of a turn, and a framework would mostly have been in the way. Each transition emits a `step` event, and each unit of work opens a trace span.

---

## Retrieval and grounding

### Chunking choices

Policies are written as *document → section → rules*, and a support question nearly always targets one rule in one section. So the chunker (`lib/server/rag/chunker.ts`) works like this:

1. **It splits on H2/H3 headings.** A section is the natural unit to retrieve. Fixed-size windows would cut rules in half, for example "refunds within 14 days… *[chunk break]* …minus prorated days used".
2. **It puts a breadcrumb at the top of each chunk** (`Refund Policy › Pro annual refunds`). The chunk carries its own context into both the embedding and the prompt. This is a cheap form of contextual retrieval.
3. **It merges tiny sections** (under 40 tokens) into the next one, so that a one-line section doesn't win on a single keyword.
4. **It splits oversized sections** (over 220 tokens) at paragraph boundaries, with a one-paragraph overlap.
5. **It tags each chunk with its tier** (`all | starter | pro | enterprise`). Once the caller's tier is known, retrieval is filtered to `all + their tier`. A Starter customer never gets quoted the Enterprise SLA.

The result is 12 documents → 44 chunks, averaging about 90 tokens. Small chunks keep citations precise, and the breadcrumb keeps the context.

### Two-stage retrieval: hybrid search, then a cross-encoder rerank

**Stage 1 (recall):** hybrid search returns the top 12 candidates.
- **Dense:** `bge-small-en-v1.5` embeddings (384-d, int8 ONNX, run in-process with transformers.js). They're stored in pgvector (HNSW, cosine) at 512 dimensions, zero-padded, which leaves cosine unchanged. Queries get bge's retrieval instruction prefix; passages don't.
- **Lexical:** Postgres `tsvector` with section headings weighted `A`, body `B` and doc title `D`, ranked with `ts_rank_cd`. In memory mode, BM25 does this job.
- **Fusion:** a weighted sum of min-max-normalised dense score, lexical score and per-chunk query-term coverage. I dropped RRF because it throws away score margins, and on policy vocabulary a decisive lexical margin is a strong signal.

**Stage 2 (precision):** a cross-encoder (`ms-marco-MiniLM-L-6-v2`, int8 ONNX) reads the query and each candidate *together* and re-orders the 12. Comparing two vectors that were computed separately can't tell "mentions refunds" apart from "answers this refund question". Reading them together can. It takes about 65 ms on this Mac and about 160–225 ms on Vercel's CPU.

Both models download once from Hugging Face (Xenova ONNX builds, 57 MB total) via `npm run models`, which runs automatically before `dev` and `build`. They ship inside the serverless function, so nothing is downloaded at request time. If they can't load, the store falls back to the hashed embedder and skips reranking, and the reason appears in `/api/health`. `EMBEDDINGS_PROVIDER=voyage` and `RERANKER=voyage` (with `VOYAGE_API_KEY`) swap in Voyage's API models instead.

### Confidence (what decides whether to escalate)

The fusion score is relative to whatever candidates came back, so it can't be used as a threshold. The cross-encoder's sigmoid output, though, *is* a usable probability that the passage answers the question, so it leads the confidence score:

```
confidence = 0.65 · rerank      – cross-encoder relevance of the top passage
           + 0.20 · coverage    – share of the query's content terms present in the top chunks
           + 0.15 · denseNorm   – best cosine, calibrated per embedder
```

| band | rule (reranked) | behaviour |
|---|---|---|
| high | ≥ 0.60 | answer and cite |
| medium | 0.20 – 0.60 | answer only what the sources say explicitly, offer a human |
| low | < 0.20 | don't answer; `escalate_to_human` with a summary |

I picked the thresholds from the dev set alone. There, off-topic questions top out at 0.06, while the weakest valid question scores 0.14. Without a reranker, the older blend and thresholds (0.58 / 0.38) apply. Thresholds can be set through `CONFIDENCE_*` env vars. The `search_policies` tool returns the band *and* plain-language guidance to the model, and the orchestrator also enforces escalation in code.

### Figure gate: no unverified numbers are shown or spoken

Amounts, percentages, dates and limits do the most damage when they're wrong. In a streaming UI or a voice call, a check after the fact is too late, because the customer has already read or heard the number. So all agent text, from Claude or the fallback engine, passes through `NumberGate` (`lib/server/agent/numberGate.ts`):

- **Text without figures streams word by word as before.** The word currently being written is always held, so neither `$` nor `1,7…` can leak out early.
- **A sentence that contains a figure is held until it ends.** Every figure in it must then appear in the **evidence the agent had at that moment**: tool outputs, retrieved policy text, verified account facts, or the caller's own words. Rounding within 0.5% is allowed.
- **Held text is checked *before* tools run.** That way, a number written before the lookup that would justify it can't be validated by evidence fetched afterwards.
- **If any figure isn't found, the unsent part of that sentence is replaced and never shown or spoken.** The turn is marked `partial`, a specialist ticket is opened, and the UI shows "⚠ N unverified figures withheld". Voice speaks from the same gated stream, so TTS is covered too.
- **What the gate leaves alone:** citation tags, ticket IDs, list numbering and bare counts of 3 or less.

The gate checks that each number is *present* in the evidence, not that it's used correctly. "Refund $38.14", taking the days-used amount as the refund, would pass. The judge below and the server-side policy engine, which executes only previewed amounts, cover that case. Figures written as words ("fourteen days") aren't checked.

Tested on 19 fallback-engine turns covering all demo flows and 10 policy questions: **0 legitimate figures withheld**. Unit tests cover invented amounts, percentages and dates, figures split across tokens, rounding, and evidence that arrives late. I haven't measured the false-withhold rate with Claude live yet.

### Citation checks: every `[S#]` is checked against the passage it cites

A citation is a promise that *this sentence is backed by that passage*. Models break that promise in three ways, and the checker (`lib/server/agent/citations.ts`) handles each one:

| Problem | When | What happens |
|---|---|---|
| **Phantom**: cites a source that was never retrieved this turn | while streaming | The tag is removed before it's shown, and the removal is recorded |
| **Misattributed**: cites the wrong one of the retrieved sources | after the answer | It's re-attributed to the source that does back the claim. The chip shows `S1→S3` and the answer is marked *partial* |
| **Unsupported**: no retrieved source backs the claim, or a figure isn't in the cited passage | after the answer | The chip is struck through, the answer is marked *unsupported*, and a specialist ticket is opened |

The **support score** is `0.7 × cross-encoder(claim, passage) + 0.3 × lexical overlap`. The cross-encoder is the same reranker used for retrieval, and the claim is the sentence with its tags and markdown removed. A figure that's missing from both the cited passage and the tool output caps the score below the weak line. A claim that cites two sources counts as backed if either one backs it; the other citation is then only marked *weak*. Results appear on the citation chips, as a "✓ n/n citations checked" badge, and as a `citations.verify` span in Instruments. They're also saved with the session history.

**Calibration (`npm run eval:citations`).** The test set has 35 hand-written *paraphrased* claims, written the way an agent phrases things rather than copied from the corpus. Each one is paired with its true source and a plausible wrong source, and there are 6 claims that *contradict* the passage they cite. The threshold is chosen on half the documents and reported on the other half:

```
test AUC: right vs wrong source 0.972 · right vs contradiction 0.958
threshold chosen on tune docs: 0.80
test @0.80: correctly cited claims accepted 94% · wrong citations accepted 9% · contradictions accepted 0/4
```

**What the checker doesn't do:**
- The cross-encoder measures *relevance*, not logical entailment. A contradiction with no numbers in it, on the right topic, can still pass. The figure check and the Haiku judge are the backstops.
- The eval set is small: 76 pairs.
- Sentences without citations aren't checked here. The judge and the figure gate cover them.

The checker has already found a real defect. The offline engine used to cite whichever policy came back first for account actions; Maya's refund cited "Approval limits". It now cites the section the policy engine actually applied ("Pro annual refunds"). Across 19 test turns, all 24 citations verify.

### Second check after the answer

When a turn finishes, the turn's **evidence** is the retrieved chunks, the tool outputs and the verified account facts. A Haiku 5.5 judge with structured output checks the answer against that evidence and returns `supported | partial | unsupported`. In fallback mode, a lexical/numeric check takes its place: every number in a claim must appear in the evidence, and claim sentences must overlap the evidence by at least 45%. If the verdict is **unsupported**, the agent opens a ticket automatically and tells the caller. The UI shows the verdict and the confidence meter, with tick marks at both thresholds.

### Measured

`npm run eval` uses the dev set (24 in-scope and 10 out-of-scope questions; tuning allowed). `npm run eval:holdout` uses the held-out set (12 + 6 questions written after tuning; **never used to tune anything**). Both sets live in `scripts/evalsets.mts`.

| | Dev: before | Dev: after | **Held-out: before** | **Held-out: after** |
|---|---|---|---|---|
| hit@1 | 75% | 96% | 58% | **83%** |
| hit@4 | 96% | 96% | 83% | **92%** |
| MRR | 0.82 | 0.96 | 0.69 | **0.88** |
| in-scope answered (not escalated) | 92% | 92% | 67% | **92%** |
| out-of-scope escalated | 100% | 100% | 67% | **83%** |
| retrieval p50 (local) | 20 ms | 67 ms | 21 ms | 65 ms |

*Before* = hashed embeddings with no reranker. *After* = bge + cross-encoder.

Held-out failures that remain:
- *"Do Starter customers get compensation for outages?"* retrieves the refund policy instead of the SLA document, which says Starter has no credits.
- *"What's included if we buy the biggest plan?"* fails because the small reranker doesn't know "biggest" means Enterprise.
- *"Can I integrate Kiln with Salesforce?"* scores 0.23, just over the escalation line.

I left these alone instead of tuning against the held-out set. With 18 questions, each one moves a metric by 5–8 points. The next step is a labelled set of about 200 questions, with chunk-level labels, run in CI.

---

## Tools and guardrails

| Tool | Requires | Notes |
|---|---|---|
| `verify_identity(email, pin)` | – | 3 attempts, then locked. Never says which field was wrong. |
| `get_subscription()` | verified | Tier, billing cycle, seats, last charge, auto-renew. |
| `get_contract_status()` | verified | `active · past_due · in_notice · expired`, term, CSM, monthly uptime. |
| `get_tier_guide(topic)` | subscription | Pulls only that tier's playbook chunks plus `all`. |
| `search_policies(query)` | – | Hybrid RAG with tier filter. Returns `[S#]` sources, confidence and guidance. |
| `execute_action(action, params, customer_confirmed)` | verified + subscription + contract | `customer_confirmed=false` returns a **dry-run preview** with exact amounts. The policy engine enforces windows, limits ($2,500 refund cap, 25% credit cap) and contract state. |
| `escalate_to_human(queue, reason, summary)` | – | Creates a ticket with a summary. Never fault-injected. |

### Safety guards (enforced in code, covered by `npm test`)

- **Server-enforced confirmation.** `execute_action(customer_confirmed=true)` only runs if three things hold. A dry-run preview created a pending action for *that* action. The confirmation arrives in a **later caller turn** than the preview. The caller's own latest message is an explicit yes. The executed parameters are the **server-stored preview values**, never the model's arguments, so an inflated amount in the tool call is ignored. Previews expire after 10 minutes.
- **Idempotent, never-retried writes.** Mutating tools run once per call: no automatic retry, because a retry after a timeout could repeat the side effect. Each confirmed action carries an idempotency key, and a duplicate confirmation replays the stored result instead of executing again.
- **Per-account lockout.** Five failed PIN attempts lock the *email* for 15 minutes, stored in Postgres. Starting new sessions doesn't reset the count. The lockout applies whether or not the email exists, so it can't be used to find out which emails are customers.
- **Secrets never reach storage or the model.** Support PINs and card-like numbers are redacted from the caller's message on arrival (`[PIN redacted]`), before session history, traces, the router or the agent see it. The PIN lives only in turn-local memory. The model calls `verify_identity` with `pin: "PROVIDED"` and the server substitutes the real value, so a PIN typed into the tool call by the model is ignored.

The model proposes and the code disposes. Preconditions throw typed `PreconditionError`s, which go back to the model as `is_error` tool results so it can recover (for example, call `get_subscription` first). Every tool input is validated with zod **before** it runs. That matters because tools use `eager_input_streaming`, and with it the API no longer validates inputs.

**Demo callers.** All of these are fictional and use `.example` domains:

| Caller | Credentials | Scenario |
|---|---|---|
| Maya Chen | `maya@lumenlabs.example` / `4821` | Pro annual, charged 8 days ago → prorated refund $1,701.86 |
| Raj Patel | `raj@northwind-freight.example` / `7390` | Enterprise in notice, October uptime 99.82% → 10% SLA credit |
| Sam Okafor | `sam@tinycup.example` / `1156` | Starter, past due → payment retry |
| Lena Duarte | `lena@helixbio.example` / `9034` | Enterprise contract expired → actions blocked, escalated to CSM |

---

## Resilience

| Failure | Detection | Response |
|---|---|---|
| Tool error or timeout | 2.5 s timeout per call | Reads: 3 attempts with jittered exponential backoff, and `tool` events stream every retry. Writes: one attempt plus an idempotency key, never auto-retried. |
| Tool keeps failing | 3 failed calls | Circuit opens for 20 s and calls fail fast. The model gets `TOOL_UNAVAILABLE` plus guidance and escalates. A `degraded` banner appears in the UI. |
| Claude timeout or connection error | `APIConnectionTimeoutError` / `APIConnectionError` | The SDK retries once. After that the **fallback planner finishes the same turn** with the same tools and guards. |
| Rate limit / overload | `RateLimitError` / `InternalServerError` (typed SDK errors, never string matching) | Same handover. The router falls back to heuristics. |
| Model refusal | `stop_reason: "refusal"` | Server-side `fallbacks: "default"` re-runs the request on a fallback model. If the whole chain refuses, the caller gets a polite reply and an offer of a human. |
| Caller disconnects or barges in | `request.signal` abort | The Claude stream is cancelled and the partial reply is saved as `interrupted`. |
| Postgres unreachable | connection error | The vector store falls back to in-process (BM25 + cosine) and sessions to memory. Both are logged. |
| No API key at all | config | The whole app runs on the deterministic engine. The UI says so. |

The **fault-injection panel** (left rail) adds LLM timeouts, 429s, slow tools and a tool failure rate from 0 to 100%. Faults are injected at the same seam where real failures happen, so you are watching the real recovery code run, not a mock of it.

---

## Voice design

- **Speech to text:** Web Speech API with `continuous` and `interimResults`. Endpointing waits 650 ms after a final result (1.1 s if interim text is still arriving).
- **Text to speech: Kokoro-82M on our GPU server** (`tts-server/`).
  - Production runs it as a small FastAPI service on a GPU: Modal by default (`tts-server/modal_app.py`, T4, scales to zero after 5 idle minutes), or any CUDA host via `tts-server/Dockerfile`. `/api/tts` authenticates with `TTS_SECRET` and streams the WAV straight to the browser.
  - The service uses the official PyTorch Kokoro: same model, same voices. Weights, voices and G2P assets are baked into the image, so cold starts download nothing.
  - On a laptop CPU it already runs ~6× faster than real time (1.6 s for 10.2 s of audio); on a GPU it's far faster.
  - **Live today it runs on Modal with 4 dedicated CPU cores** (`TTS_GPU=none`), because Modal requires a payment method before it will run GPU functions. Measured end to end through Vercel: about 1.2 s for a 2.3 s opening clip and 1.9 s for a 4.3 s sentence, so speech is produced faster than it plays. Cold start is ~5 s, and opening voice mode triggers it. On the in-process Vercel CPU the same clips took 4.5–9 s.
  - Switching to the GPU is `modal deploy tts-server/modal_app.py` (T4 by default).
  - If the service is down, `/api/tts` returns 503 in ~0.1 s and the browser voice covers that clip.
  - Without `TTS_URL` (local dev), the in-process ONNX path below is used.
- **In-process fallback: Kokoro-82M on the web server's CPU.**
  - `POST /api/tts {text, voice}` runs the int8 ONNX model on the server CPU through onnxruntime-node and returns a 16-bit 24 kHz WAV. Callers download nothing.
  - Locally it synthesises **~2.5× faster than real time**: ~3.9 s for a 10.4 s clip, 0.9 s cold warm-up.
  - The weights (92 MB) and voice files are fetched at build time and ship only with the TTS function. That function is 179 MB, and the chat function is 117 MB, because each one bundles only its own models.
  - `GET /api/tts` warms the model when voice mode opens.
- **Streaming:** the reply is cut into chunks (`lib/client/speechChunks.ts`).
  - The first chunk is the reply's first clause, so audio starts sooner. After that, whole sentences go out as they complete, very short sentences join the next one, and amounts are never split.
  - Each chunk is POSTed as soon as it exists, with up to 3 in flight. Separate requests can run on separate serverless instances, so a long reply is synthesised in parallel. Clips play strictly in order.
- **Never silent:** if a clip fails (network, server error, decode error, or the browser blocking audio), that clip is spoken with the browser's `speechSynthesis` and the deck shows "browser voice filling in".
  - Audio output is unlocked on the Voice toggle click, as browsers require.
  - Replies are spoken whenever voice mode is on, including questions typed while in voice mode. Earlier versions only spoke when the microphone had started, so a typed question in voice mode got a silent answer.
- **Playback and barge-in:** clips are decoded with Web Audio and pass through an `AnalyserNode`, so the scope shows the agent's real waveform. Barge-in (energy above an adaptive threshold, the Space key or Stop) aborts pending TTS requests, stops the current clip and aborts the in-flight turn on the server.
- **Text normalisation:** `[S#]` tags, en-dash ranges ("5–7" becomes "5 to 7") and "%" are normalised before speech. Kokoro itself reads amounts ("$1,701.86"), years and decimals.

## LLM providers

- **OpenRouter (used when `OPENROUTER_API_KEY` is set). The default model is `deepseek/deepseek-v4.1-flash`.** It streams chat completions with OpenAI-style function calling over the same seven tools, with `reasoning: {effort: "low"}` shown in the trace. The router and the grounding judge use JSON mode plus zod validation, and fall back to the heuristics if the JSON is malformed. Cost per call is OpenRouter's own `usage.cost`. 429 and 5xx responses and timeouts map to the same degraded-mode handover as the Anthropic errors.
- **Backup model: `openai/gpt-4o-mini`, using the same key.** Two layers:
  - OpenRouter's `models` fallback list covers hard provider errors.
  - The orchestrator switches a turn to the backup when DeepSeek times out, rate-limits or returns 5xx before any text was streamed. The UI shows "switched to backup model".
  - If the backup also fails, the deterministic engine finishes the turn.
  - Fault injection: **LLM timeout** fails only the primary, to demo the backup; **Rate limit 429** fails the whole provider, to demo the deterministic engine.
- **Anthropic (used when only `ANTHROPIC_API_KEY` is set):** details below.
- **Neither key set:** the deterministic engine runs everything.

## Claude usage

- **Agent:** `claude-opus-5-5` with adaptive thinking (`display: "summarized"`, shown in the drawer) and `effort: low` (configurable) to keep voice fast. It runs a manual streaming tool loop and checks `stop_reason` before running tools (`max_tokens`, `refusal`).
- **Router and judge:** `claude-haiku-5-5` with structured outputs (`zodOutputFormat`) and thinking off, so they are fast and cheap.
- **Refusal fallback:** server-side `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`) is enabled on the agent call.
- **Prompt caching:** the top-level system prompt is frozen and cached. Everything that changes per turn (caller identity, plan, pending action, channel) goes in a **mid-conversation `role: "system"` message** after the user turn. That keeps the cached prefix stable and gives operator authority to facts the caller can't forge.
- **History:** earlier turns are replayed as **text only**, with no thinking blocks. Windowing and summarising older turns therefore can't invalidate a signed thinking block. Within a turn the history is append-only.
- **Cost:** estimated from `usage` per call, at Opus 5.5 $4/$20, Haiku 5.5 $0.10/$0.50 per million tokens, and cache reads.

---

## Key trade-offs

1. **Self-hosted neural TTS on our server plus browser speech recognition, not a hosted speech-to-speech API.** There's no key, no per-character fee and no model download for callers, and voice reuses *exactly* the same agent, tools and memory as chat. The costs: server CPU per clip, a voice quality ceiling set by an 82M-parameter model, and the browser's recognition (Firefox has none; echo cancellation works best with headphones). A hosted streaming voice (ElevenLabs Flash, Cartesia Sonic) is the next upgrade behind the same `/api/tts` interface.
2. **SSE instead of WebSockets.** Each turn is one request and one stream. Aborting the request *is* the interruption signal, and it runs on serverless with no socket server. The cost: client-to-server messages during a turn need a new request, which is fine for this interaction model.
3. **Small local models instead of API models by default.** bge-small and a MiniLM cross-encoder run in-process with no key and no per-call cost. The cost: 57 MB of weights in the function, a slower cold start, and lower quality than large hosted models. The small reranker misses some colloquial phrasing, for example "biggest plan" meaning Enterprise. Voyage `voyage-3.5` and `rerank-2.5` are one env var away. A hashed n-gram embedder stays in as the zero-dependency fallback.
4. **The code is the policy engine, not the prompt.** Refund windows, caps and contract states live in `registry.ts`. The LLM decides *what* to do and *how to say it*, but it can't talk itself into a $6,000 refund.
5. **A deterministic fallback engine** costs some duplicated logic (intent rules, an extractive answerer). In return, the system degrades to "less fluent" instead of "down", and it can be demoed with no key at all.
6. **Lazy indexing on first request.** It needs no migration step and is safe under concurrent cold starts thanks to advisory locks. The first request after a corpus change pays the indexing cost of about 1 second.

---

## Running it

```bash
npm install
cp .env.example .env.local    # optional: ANTHROPIC_API_KEY, DATABASE_URL
npm run dev                   # http://localhost:3000
```

- With **no env vars**, everything runs in-process: memory vector store, deterministic engine.
- Adding **`DATABASE_URL`** (Postgres with pgvector, e.g. Neon) creates the schema and builds the index automatically on the first request. `npm run ingest` does it ahead of time.
- Adding **`ANTHROPIC_API_KEY`** turns on the Claude agent, router and judge.
- `npm run eval` runs the retrieval and escalation eval (development set). `npm run eval:holdout` runs the held-out set.
- `npm test` runs the regression tests (citations, figure gate, retrieval, confirmation, idempotency, lockout, redaction). They need no network or database once the models are fetched.
- `npm run eval:citations` calibrates and evaluates the citation checker.

### Deploying (Vercel)

Import the repo and set `DATABASE_URL`, plus `ANTHROPIC_API_KEY` if you want Claude. The chat route runs on the Node runtime with `maxDuration = 60`, and the knowledge base ships with the function through `outputFileTracingIncludes`. A per-IP token bucket (20 requests/min) stops a public URL from running up an LLM bill.

### Layout

```
app/api/chat/route.ts         SSE endpoint, abort propagation, rate limit
app/api/session · health      session restore/reset, status lamps
lib/server/agent/             orchestrator (state machine), router, verify, fallback planner, prompts
lib/server/tools/             registry + policy engine, resilience (retry/breaker/chaos), mock CRM
lib/server/rag/               chunker, embedders (bge / hash / Voyage), cross-encoder reranker, pgvector/memory stores, retrieval + confidence
lib/server/memory/            session store (Postgres JSONB, memory fallback)
lib/client/                   useAgent (SSE reducer), useVoice (STT, barge-in), server-voice player, speech chunker
components/                   Console, Ledger, VoiceDeck, Instruments, Rail
knowledge/                    12 policy docs (Markdown + front-matter tier tags)
lib/server/security/          PIN/card redaction, per-account lockout
lib/server/tts/               Kokoro-82M on the server, WAV encoding (served by app/api/tts)
scripts/                      ingest, model fetch, eval (dev + held-out sets)
tts-server/                   GPU TTS service: FastAPI + Kokoro (server.py), Modal deploy, Dockerfile
tests/                        safety, figure-gate, retrieval and citation regression tests
```
