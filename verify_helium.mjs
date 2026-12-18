#!/usr/bin/env node
/**
 * Reproducible Gemini API verification & thinking-level benchmark for Gemini Helium (`gemini-helium`).
 *
 * Usage:
 *   GEMINI_API_KEY=... node verify_helium.mjs                  # Full benchmark suite
 *   GEMINI_API_KEY=... node verify_helium.mjs --guardrails-only # HTTP 400 guardrail checks ($0.00 billed)
 */
import fs from 'node:fs';
import { buildAuditPdfBuffer, EXPECTED_CHECKSUM, EXPECTED_TALLEST_REGION } from './pdf_fixture.mjs';

const API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
if (!API_KEY) {
    console.error('Missing GEMINI_API_KEY environment variable.');
    process.exit(1);
}

const GUARDRAILS_ONLY = process.argv.includes('--guardrails-only');
const OUT_FILE = (() => {
    const idx = process.argv.indexOf('--out');
    return idx !== -1 ? process.argv[idx + 1] : null;
})();

const cfg = JSON.parse(fs.readFileSync(new URL('./config.json', import.meta.url), 'utf8'));
const workerSource = fs.readFileSync(new URL('./fixtures/payout_worker.py', import.meta.url), 'utf8');

async function postInteraction(body, apiVersion = cfg.api_version) {
    const url = `https://generativelanguage.googleapis.com/${apiVersion}/interactions`;
    const t0 = performance.now();
    const res = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': API_KEY,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(cfg.timeout_ms),
    });
    const ms = Math.round(performance.now() - t0);
    const json = await res.json();
    return { status: res.status, ms, json };
}

async function deleteInteraction(id, apiVersion = cfg.api_version) {
    if (!id) return;
    await fetch(`https://generativelanguage.googleapis.com/${apiVersion}/interactions/${id}`, {
        method: 'DELETE',
        headers: { 'x-goog-api-key': API_KEY },
    }).catch(() => {});
}

function extractOutputText(json) {
    const containers = json.outputs || json.steps || [];
    const chunks = [];
    for (const item of containers) {
        if (item.type === 'text' && typeof item.text === 'string') {
            chunks.push(item.text);
        } else if (item.type === 'model_output' && Array.isArray(item.content)) {
            for (const c of item.content) {
                if (c.type === 'text' && typeof c.text === 'string') chunks.push(c.text);
            }
        }
    }
    return chunks.join('');
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0 ? sorted[mid] : +((sorted[mid - 1] + sorted[mid]) / 2).toFixed(2);
}

function computeCallCostUsd(model, usage, tier = 'standard') {
    if (!usage) return null;
    const rates = cfg.pricing_per_1m_usd[model];
    const inRate = tier === 'flex' ? rates.flex_input : rates.input;
    const cacheRate = tier === 'flex' ? rates.cached_input * 0.5 : rates.cached_input;
    const outRate = tier === 'flex' ? rates.flex_output : rates.output;
    const cached = usage.total_cached_tokens || 0;
    const freshIn = Math.max(0, (usage.total_input_tokens || 0) - cached);
    const billedOut = (usage.total_output_tokens || 0) + (usage.total_thought_tokens || 0);
    return +((freshIn * inRate + cached * cacheRate + billedOut * outRate) / 1e6).toFixed(6);
}

// 10 planted production bugs in fixtures/payout_worker.py
const BUG_RUBRIC = [
    {
        id: 'B01_TIMING_HMAC',
        test: (t) => /compare_digest|timing[\s-]*(attack|side|safe|leak)|constant[\s-]*time/i.test(t),
    },
    {
        id: 'B02_AUTOCOMMIT_SKIP_LOCKED',
        test: (t) => /autocommit[\s\S]{0,180}(for update|skip locked|lock)|for update[\s\S]{0,180}autocommit/i.test(t),
    },
    {
        id: 'B03_NON_ATOMIC_REDIS_LOCK',
        test: (t) => /(get[\s\S]{0,100}setex|non[\s-]*atomic|toctou|set\b[\s\S]{0,60}\bnx\b)/i.test(t),
    },
    {
        id: 'B04_LATE_BINDING_LAMBDA',
        test: (t) => /(late[\s-]*binding|closure|lambda[\s\S]{0,140}lock_key|loop variable)/i.test(t),
    },
    {
        id: 'B05_NO_HTTP_TIMEOUT_RENEWAL',
        test: (t) => /timeout/i.test(t) && /requests\.post/i.test(t),
    },
    {
        id: 'B06_SYNC_IO_BLOCKS_EVENT_LOOP',
        test: (t) => /(event loop|blocking|time\.sleep|requests\.post[\s\S]{0,120}async)/i.test(t),
    },
    {
        id: 'B07_FLOAT_CENTS_TRUNCATION',
        test: (t) => /(float|ieee|19\.99|decimal|round|truncat)[\s\S]{0,120}(100|cents|amount_eur)/i.test(t),
    },
    {
        id: 'B08_MISSING_IDEMPOTENCY_DOUBLE_PAY',
        test: (t) => /(idempoten|double[\s-]*(pay|charge|transfer)|duplicate[\s-]*(pay|transfer))/i.test(t),
    },
    {
        id: 'B09_UNOWNED_LOCK_DELETE',
        test: (t) => /(redis\.delete|delete\(lock_key\)|lua|owner|worker_token)[\s\S]{0,160}(delete|lock|expir|another worker)/i.test(t),
    },
    {
        id: 'B10_MUTABLE_DEFAULT_ARG',
        test: (t) => /mutable default|failed_ids\s*[:=]\s*\[\]|default[\s-]*argument[\s\S]{0,80}list/i.test(t),
    },
];

function scoreAuditOutput(rawText) {
    const matched = [];
    const missed = [];
    for (const bug of BUG_RUBRIC) {
        if (bug.test(rawText)) matched.push(bug.id);
        else missed.push(bug.id);
    }
    return { count: matched.length, total: BUG_RUBRIC.length, matched, missed };
}

async function runGuardrails() {
    console.log('\n=== 1. Migration & Billing Guardrails ===');
    const checks = [
        {
            name: 'top_k=40 rejected on Interactions API',
            body: { model: cfg.helium_model, input: 'PONG', generation_config: { top_k: 40 }, store: false },
            expectStatus: 400,
        },
        {
            name: 'thinking_budget=1024 rejected on Developer API v1',
            body: { model: cfg.helium_model, input: 'PONG', generation_config: { thinking_budget: 1024 }, store: false },
            expectStatus: 400,
        },
        {
            name: 'temperature=2.5 out-of-range rejected',
            body: { model: cfg.helium_model, input: 'PONG', generation_config: { temperature: 2.5 }, store: false },
            expectStatus: 400,
        },
        {
            name: 'cached_content explicit cache field rejected',
            body: { model: cfg.helium_model, input: 'PONG', cached_content: 'cachedContents/test123', store: false },
            expectStatus: 400,
        },
    ];

    const results = [];
    for (const c of checks) {
        const res = await postInteraction(c.body);
        const ok = res.status === c.expectStatus;
        const msg = res.json?.error?.message?.trim() || 'OK';
        console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${c.name} -> HTTP ${res.status}: ${msg}`);
        results.push({ name: c.name, status: res.status, expectStatus: c.expectStatus, error: msg });
    }
    return results;
}

async function runThinkingBenchmark() {
    console.log('\n=== 2. Thinking Levels & Hydrogen/Neon Code Audit Benchmark (4 runs each, median of last 3) ===');
    const auditPrompt = [
        'Audit the following Python production payout worker for concrete bugs, race conditions, security flaws, and data-corruption traps.',
        'Return JSON matching the schema with every distinct bug you find. Be concise: 1-2 sentences per bug.',
        '',
        '```python',
        workerSource.trim(),
        '```',
    ].join('\n');

    const responseSchema = {
        type: 'object',
        properties: {
            found_bugs: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        function_name: { type: 'string' },
                        bug_summary: { type: 'string' },
                        fix: { type: 'string' },
                    },
                    required: ['function_name', 'bug_summary', 'fix'],
                },
            },
        },
        required: ['found_bugs'],
    };

    const matrix = [
        ...cfg.thinking_levels.map((lvl) => ({ label: `helium:${lvl}`, model: cfg.helium_model, level: lvl })),
        { label: 'hydrogen:high', model: cfg.hydrogen_model, level: 'high' },
        { label: 'neon:high', model: cfg.neon_model, level: 'high' },
    ];

    const summary = [];
    for (const item of matrix) {
        const runs = [];
        for (let r = 0; r < cfg.runs_per_level; r++) {
            const res = await postInteraction({
                model: item.model,
                input: auditPrompt,
                generation_config: {
                    thinking_level: item.level,
                    max_output_tokens: 65536,
                },
                response_format: {
                    type: 'text',
                    mime_type: 'application/json',
                    schema: responseSchema,
                },
                store: false,
            });
            if (res.status !== 200) {
                throw new Error(`${item.label} run ${r + 1} failed (${res.status}): ${JSON.stringify(res.json)}`);
            }
            const text = extractOutputText(res.json);
            const u = res.json.usage;
            const score = scoreAuditOutput(text);
            const billedOutput = (u.total_output_tokens || 0) + (u.total_thought_tokens || 0);
            const usageIdentityHolds =
                u.total_tokens === (u.total_input_tokens || 0) + (u.total_output_tokens || 0) + (u.total_thought_tokens || 0);
            runs.push({
                run: r + 1,
                ms: res.ms,
                inputTokens: u.total_input_tokens,
                visibleOutputTokens: u.total_output_tokens,
                thoughtTokens: u.total_thought_tokens,
                billedOutputTokens: billedOutput,
                totalTokens: u.total_tokens,
                usageIdentityHolds,
                costUsd: computeCallCostUsd(item.model, u),
                bugsFound: score.count,
                matched: score.matched,
                missed: score.missed,
            });
        }
        const tail = runs.slice(1); // median of last 3 runs
        const row = {
            label: item.label,
            model: item.model,
            level: item.level,
            medianLatencySec: +(median(tail.map((x) => x.ms)) / 1000).toFixed(2),
            medianInputTokens: median(tail.map((x) => x.inputTokens)),
            medianVisibleOutputTokens: median(tail.map((x) => x.visibleOutputTokens)),
            medianThoughtTokens: median(tail.map((x) => x.thoughtTokens)),
            medianBilledOutputTokens: median(tail.map((x) => x.billedOutputTokens)),
            thoughtShareOfBilledOutputPct: +(
                (median(tail.map((x) => x.thoughtTokens)) / Math.max(1, median(tail.map((x) => x.billedOutputTokens)))) *
                100
            ).toFixed(1),
            medianCostUsd: median(tail.map((x) => x.costUsd)),
            medianBugsFound: median(tail.map((x) => x.bugsFound)),
            allRunsBugsFound: runs.map((x) => x.bugsFound),
            usageIdentityAllTrue: runs.every((x) => x.usageIdentityHolds),
            sampleMissed: tail[tail.length - 1].missed,
            runs,
        };
        console.log(
            `  ${row.label.padEnd(15)} | latency=${String(row.medianLatencySec).padStart(5)}s | visibleOut=${String(row.medianVisibleOutputTokens).padStart(5)} | thought=${String(row.medianThoughtTokens).padStart(5)} | billedOut=${String(row.medianBilledOutputTokens).padStart(5)} | bugs=${row.medianBugsFound}/10 [${row.allRunsBugsFound.join(',')}] | missed=${row.sampleMissed.join(',') || 'none'}`,
        );
        summary.push(row);
    }
    return summary;
}

async function uploadPdfFile(pdfBuf) {
    // Simple multipart/raw resumable upload via Gemini Files API
    const startRes = await fetch('https://generativelanguage.googleapis.com/upload/v1beta/files', {
        method: 'POST',
        headers: {
            'x-goog-api-key': API_KEY,
            'X-Goog-Upload-Protocol': 'resumable',
            'X-Goog-Upload-Command': 'start',
            'X-Goog-Upload-Header-Content-Length': String(pdfBuf.length),
            'X-Goog-Upload-Header-Content-Type': 'application/pdf',
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ file: { display_name: 'helium-audit-fixture.pdf' } }),
    });
    const uploadUrl = startRes.headers.get('x-goog-upload-url');
    if (!uploadUrl) throw new Error(`Failed to initiate PDF upload: ${startRes.status}`);

    const finishRes = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
            'Content-Length': String(pdfBuf.length),
            'X-Goog-Upload-Offset': '0',
            'X-Goog-Upload-Command': 'upload, finalize',
        },
        body: pdfBuf,
    });
    const meta = await finishRes.json();
    return meta.file;
}

async function deleteUploadedFile(fileName) {
    if (!fileName) return;
    await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileName}`, {
        method: 'DELETE',
        headers: { 'x-goog-api-key': API_KEY },
    }).catch(() => {});
}

async function runPdfLayersTest() {
    console.log('\n=== 3. PDF Default (page_image) vs page_text vs Both Layers ===');
    const pdfBuf = buildAuditPdfBuffer();
    const uploaded = await uploadPdfFile(pdfBuf);
    try {
        const question =
            'Answer in JSON with two fields: "tallest_region" (which region has the tallest bar in Figure 1 on page 1: us-east, eu-west, or ap-south — if no chart bars are visible, return "unknown") and "batch_0917_sha256" (the exact 64-character sha256 value for BATCH-2026-Q4-0917 on page 2).';
        const schema = {
            type: 'object',
            properties: {
                tallest_region: { type: 'string' },
                batch_0917_sha256: { type: 'string' },
            },
            required: ['tallest_region', 'batch_0917_sha256'],
        };

        const modes = [
            {
                label: 'default (page_image only, medium res)',
                docPart: { type: 'document', uri: uploaded.uri, mime_type: 'application/pdf' },
            },
            {
                label: 'default + resolution="high" (page_image 288 DPI)',
                docPart: { type: 'document', uri: uploaded.uri, mime_type: 'application/pdf', resolution: 'high' },
            },
            {
                label: 'content_layers=["page_text"] only',
                docPart: {
                    type: 'document',
                    uri: uploaded.uri,
                    mime_type: 'application/pdf',
                    processing: { type: 'static', page_options: { content_layers: ['page_text'] } },
                },
            },
            {
                label: 'content_layers=["page_image", "page_text"]',
                docPart: {
                    type: 'document',
                    uri: uploaded.uri,
                    mime_type: 'application/pdf',
                    processing: { type: 'static', page_options: { content_layers: ['page_image', 'page_text'] } },
                },
            },
        ];

        const out = [];
        for (const m of modes) {
            const res = await postInteraction({
                model: cfg.helium_model,
                input: [m.docPart, { type: 'text', text: question }],
                generation_config: { thinking_level: 'high' },
                response_format: { type: 'text', mime_type: 'application/json', schema },
                store: false,
            });
            if (res.status !== 200) {
                console.log(`  [WARN] ${m.label} returned HTTP ${res.status}:`, JSON.stringify(res.json));
                out.push({ label: m.label, status: res.status, error: res.json });
                continue;
            }
            const parsed = JSON.parse(extractOutputText(res.json));
            const chartOk = parsed.tallest_region?.toLowerCase().trim() === EXPECTED_TALLEST_REGION;
            const hashOk = parsed.batch_0917_sha256?.toLowerCase().trim() === EXPECTED_CHECKSUM;
            const row = {
                label: m.label,
                inputTokens: res.json.usage.total_input_tokens,
                thoughtTokens: res.json.usage.total_thought_tokens,
                outputTokens: res.json.usage.total_output_tokens,
                ms: res.ms,
                chartOk,
                hashOk,
                parsed,
            };
            console.log(
                `  ${m.label.padEnd(43)} | inTokens=${String(row.inputTokens).padStart(5)} | chartOk=${chartOk} (${parsed.tallest_region}) | hashOk=${hashOk}`,
            );
            out.push(row);
        }
        return out;
    } finally {
        await deleteUploadedFile(uploaded.name);
    }
}

async function runWorkflowAndCachingTest() {
    console.log('\n=== 4. Implicit Caching (>=4,096 tokens), Flex Tier, and Neon -> Helium Handoff ===');
    // Build a deterministic >5,000-token technical specification prefix
    const specBlocks = [];
    for (let i = 1; i <= 95; i++) {
        specBlocks.push(
            `Service module SVC_${String(i).padStart(3, '0')}: handles partition shard ${i} with max_inflight=${16 + (i % 8)}, retry_backoff_ms=${100 * (1 + (i % 5))}, circuit_breaker_error_ratio=0.${20 + (i % 30)}, dead_letter_topic="dlq.shard.${i}.events.v2", and quorum_ack="majority_sync".`,
        );
    }
    const sharedPrefix = `ARCHITECTURE SPECIFICATION (95 SHARDS):\n${specBlocks.join('\n')}\n\n`;

    // Warm implicit cache on call #1, wait 4s for prefix indexing, then probe #2 and #3
    const cacheRuns = [];
    for (let turn = 1; turn <= 3; turn++) {
        if (turn === 2) await new Promise((r) => setTimeout(r, 4000));
        const res = await postInteraction({
            model: cfg.helium_model,
            input: `${sharedPrefix}Question ${turn}: What is the dead_letter_topic and retry_backoff_ms for SVC_0${turn * 25}? Reply in one short line.`,
            generation_config: { thinking_level: 'low' },
            store: false,
        });
        cacheRuns.push({
            turn,
            status: res.status,
            ms: res.ms,
            inputTokens: res.json.usage?.total_input_tokens,
            cachedTokens: res.json.usage?.total_cached_tokens,
            costUsd: computeCallCostUsd(cfg.helium_model, res.json.usage),
        });
        console.log(
            `  Implicit cache probe #${turn}: status=${res.status}, input=${res.json.usage?.total_input_tokens}, cached=${res.json.usage?.total_cached_tokens}, cost=$${computeCallCostUsd(cfg.helium_model, res.json.usage)}`,
        );
    }

    // Flex tier vs Standard tier latency check (3 runs each at high; check v1 vs v1beta on Flex)
    const flexPrompt =
        'Write a 12-line Python function using Decimal("0.01") with ROUND_HALF_UP to convert EUR amounts into integer cents safely, including two doctests.';
    const tierStats = {};
    for (const tier of ['standard', 'flex']) {
        const runs = [];
        for (let r = 0; r < 3; r++) {
            const body = {
                model: cfg.helium_model,
                input: flexPrompt,
                generation_config: { thinking_level: 'high' },
                store: false,
            };
            if (tier === 'flex') body.service_tier = 'flex';
            const apiVer = tier === 'flex' ? 'v1beta' : cfg.api_version;
            const res = await postInteraction(body, apiVer);
            if (res.status !== 200) {
                console.log(`  [NOTE] Service tier [${tier}] run ${r + 1} returned HTTP ${res.status}: ${JSON.stringify(res.json?.error || res.json)}`);
                runs.push({ status: res.status, ms: res.ms, error: res.json?.error });
                continue;
            }
            runs.push({
                status: 200,
                ms: res.ms,
                billedOutput: (res.json.usage?.total_output_tokens || 0) + (res.json.usage?.total_thought_tokens || 0),
                costUsd: computeCallCostUsd(cfg.helium_model, res.json.usage, tier),
            });
        }
        const okRuns = runs.filter((x) => x.status === 200);
        tierStats[tier] = {
            okCount: okRuns.length,
            medianLatencySec: okRuns.length ? +(median(okRuns.map((x) => x.ms)) / 1000).toFixed(2) : null,
            medianCostUsd: okRuns.length ? median(okRuns.map((x) => x.costUsd)) : null,
            runs,
        };
        console.log(
            `  Service tier [${tier.padEnd(8)}]: ok=${okRuns.length}/3, median latency=${tierStats[tier].medianLatencySec}s, median cost=$${tierStats[tier].medianCostUsd}`,
        );
    }

    // Stateful Neon planner -> Helium executor handoff
    let planId = null;
    let execId = null;
    let handoff = null;
    try {
        const planRes = await postInteraction({
            model: cfg.neon_model,
            input: 'List the 3 exact invariants required for a safe Redis distributed lock release with fencing tokens. Keep under 90 words.',
            generation_config: { thinking_level: 'high' },
            store: true,
        });
        planId = planRes.json?.id;
        const execRes = await postInteraction({
            model: cfg.helium_model,
            previous_interaction_id: planId,
            input: 'Implement invariant #2 (atomic owner check-and-delete) as a minimal Redis Lua script in 5 lines.',
            generation_config: { thinking_level: 'high' },
            store: true,
        });
        execId = execRes.json?.id;
        handoff = {
            neonTurn1Status: planRes.status,
            neonTurn1Ms: planRes.ms,
            neonTurn1Usage: planRes.json?.usage,
            heliumTurn2Status: execRes.status,
            heliumTurn2Ms: execRes.ms,
            heliumTurn2Usage: execRes.json?.usage,
            heliumTurn2OutputSample: extractOutputText(execRes.json).slice(0, 200),
        };
        console.log(
            `  Neon->Helium handoff: Turn1=${planRes.status} (${planRes.ms}ms) -> Turn2=${execRes.status} (${execRes.ms}ms), Lua output valid=${/redis\.call/i.test(handoff.heliumTurn2OutputSample)}`,
        );
    } finally {
        await deleteInteraction(execId);
        await deleteInteraction(planId);
    }

    return { cacheRuns, tierStats, handoff };
}

async function main() {
    const report = { timestampUtc: new Date().toISOString() };
    report.guardrails = await runGuardrails();
    if (!GUARDRAILS_ONLY) {
        report.thinkingBenchmark = await runThinkingBenchmark();
        report.pdfLayers = await runPdfLayersTest();
        report.workflowAndCaching = await runWorkflowAndCachingTest();
    }
    if (OUT_FILE) {
        fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
        console.log(`\nWrote JSON report to ${OUT_FILE}`);
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
