# Gemini Helium API Verification & Thinking-Level Benchmark

Reproducible Node.js (zero external dependencies, Node 20+) verification harness and code-audit benchmark for **Google Gemini Helium (`gemini-helium`)** on the Gemini Interactions API (`v1` and `v1beta`).

Companion engineering teardown, cost-per-task analysis, and migration guide:
- **English:** [Gemini Helium Explained: Benchmarks, Pricing, Thinking Levels and Live API Traps vs. Claude Opus 5.5](https://www.alekseialeinikov.com/en/blog/topics/ai/gemini-helium-explained-benchmarks-pricing-vs-claude-opus-5-5)
- **Deutsch:** [Gemini Helium erklärt: Benchmarks, Preise, Thinking-Stufen und Live-API-Tests vs. Claude Opus 5.5](https://www.alekseialeinikov.com/de/blog/topics/ai/gemini-helium-erklaert-benchmarks-preise-vs-claude-opus-5-5)

## What It Verifies

1. **Migration & Billing Guardrails (`--guardrails-only`, `$0.00` billed):**
   - `generation_config.top_k` returns `HTTP 400 invalid_request` (`Unknown parameter 'top_k'`).
   - `generation_config.thinking_budget` returns `HTTP 400 invalid_request` on the Gemini Developer API (`v1/interactions`) as well as Google Cloud.
   - Out-of-range `temperature: 2.5` returns `HTTP 400 invalid_request`, while in-range custom values are accepted and ignored.
   - Explicit caching (`cached_content`) returns `HTTP 400 invalid_request` (`Unknown parameter 'cached_content'`).
2. **Thinking-Level & Successor Code-Audit Benchmark (`minimal`, `low`, `medium`, `high`, `xhigh` vs. `gemini-4-hydrogen` and `gemini-4-neon`):**
   - Runs 4 iterations per configuration (reporting the median of the last 3 runs) against `fixtures/payout_worker.py`, a production-style async payout service containing 10 distinct bugs across HMAC timing safety, Postgres `FOR UPDATE SKIP LOCKED` under `autocommit`, Redis distributed locking, Python loop closure binding, `asyncio` event-loop blocking, IEEE-754 float truncation, and non-idempotent retries.
   - Verifies the Interactions API billing identity `total_tokens === total_input_tokens + total_output_tokens + total_thought_tokens`, demonstrating that `usage.total_output_tokens` **excludes** `usage.total_thought_tokens` even though both bill at the output token rate.
3. **PDF `content_layers` & `resolution` Trade-off (`pdf_fixture.mjs`):**
   - Generates a deterministic 2-page PDF in pure Node.js with a vector-drawn bar chart on Page 1 (no numeric heights in the text stream) and a dense 4.5pt monospace SHA-256 settlement manifest on Page 2.
   - Compares Helium's new default (`page_image` only at default `medium` resolution), `resolution: "high"`, `content_layers: ["page_text"]`, and `content_layers: ["page_image", "page_text"]` on input token cost, chart comprehension, and exact 64-character hex digest accuracy.
4. **Implicit Context Caching, Flex Tier (`service_tier: "flex"`), and Cross-Model Handoff (`gemini-4-neon` → `gemini-helium`):**
   - Probes implicit prefix caching above 4,096 tokens, `service_tier: "flex"` (50% discount), and stateful `previous_interaction_id` handoff from a `gemini-4-neon` planning turn to a `gemini-helium` implementation turn.

## Quick Start

```bash
# Free HTTP 400 migration guardrail checks ($0.00 billed)
GEMINI_API_KEY="your-api-key" npm run guardrails

# Full verification & 4-run thinking-level benchmark suite
GEMINI_API_KEY="your-api-key" npm run verify
```
