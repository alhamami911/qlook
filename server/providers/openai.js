"use strict";

const API_BASE = "https://api.openai.com/v1";

// Error codes OpenAI uses when the account is out of credit or over a spend,
// usage or rate limit. None of them is fixed by retrying straight away.
const QUOTA_CODES = new Set([
    "insufficient_quota",
    "credit_balance_exhausted",
    "rate_limit_exceeded",
    "organization_spend_limit_exceeded",
    "project_spend_limit_exceeded",
    "api_key_spend_limit_exceeded",
    "organization_usage_limit_exceeded",
    "slow_down"
]);

function providerMessage(data, status) {
    const message = data?.error?.message;
    if (typeof message === "string" && message) return message.slice(0, 500);
    return status ? `HTTP ${status}` : "No provider error details";
}

function isQuotaError(status, error) {
    return status === 429 || QUOTA_CODES.has(error?.code) || error?.type === "insufficient_quota";
}

// Sorts a failed HTTP response into the shared failure kinds.
function classifyResponse(status, data) {
    const message = providerMessage(data, status);
    if (isQuotaError(status, data?.error)) return { kind: "quota", status, message };
    // The key itself is rejected (revoked, rotated, wrong project): no retry
    // can succeed until an admin saves a working key.
    if (status === 401 || status === 403) return { kind: "auth", status, message };
    return { kind: "provider_error", status, message };
}

function isWebUrl(value) {
    return typeof value === "string" && /^https?:\/\//i.test(value);
}

// Cited pages come first because they carry titles; pages the search only
// consulted follow, so a product the report names can still be matched to the
// page the model actually saw.
function collectSources(output) {
    const byUrl = new Map();
    const add = (url, title) => {
        if (!isWebUrl(url)) return;
        const existing = byUrl.get(url);
        if (!existing) byUrl.set(url, { uri: url, title: title || undefined });
        else if (!existing.title && title) existing.title = title;
    };
    for (const item of output) {
        if (item?.type !== "message" || !Array.isArray(item.content)) continue;
        for (const part of item.content) {
            for (const annotation of part?.annotations || []) {
                if (annotation?.type === "url_citation") add(annotation.url, annotation.title);
            }
        }
    }
    for (const item of output) {
        if (item?.type !== "web_search_call") continue;
        const action = item.action || {};
        for (const source of action.sources || []) add(source?.url);
        if (action.type === "open_page" || action.type === "find_in_page") add(action.url);
    }
    return [...byUrl.values()];
}

function collectQueries(output) {
    const queries = [];
    for (const item of output) {
        if (item?.type !== "web_search_call" || item.action?.type !== "search") continue;
        const { query, queries: many } = item.action;
        for (const value of [query, ...(Array.isArray(many) ? many : [])]) {
            if (typeof value === "string" && value && !queries.includes(value)) queries.push(value.slice(0, 300));
        }
    }
    return queries;
}

// Maps OpenAI usage onto the token fields the cost estimate and admin page read.
function mapUsage(usage, output) {
    if (!usage && !output.length) return null;
    const input = Number(usage?.input_tokens) || 0;
    const outputTokens = Number(usage?.output_tokens) || 0;
    const reasoning = Number(usage?.output_tokens_details?.reasoning_tokens) || 0;
    return {
        promptTokenCount: input,
        candidatesTokenCount: Math.max(0, outputTokens - reasoning),
        thoughtsTokenCount: reasoning,
        totalTokenCount: Number(usage?.total_tokens) || input + outputTokens,
        // Every web search call is billed, so each one counts.
        webSearchRequests: output.filter((item) => item?.type === "web_search_call").length
    };
}

function requestBody(config, prompt, maxSearches, allowedDomains = [], schema = null) {
    // Search stays on the approved marketplaces when they are given.
    const tool = allowedDomains.length ? { type: "web_search", filters: { allowed_domains: allowedDomains } } : { type: "web_search" };
    const body = {
        model: config.model,
        input: prompt,
        tools: [tool],
        include: ["web_search_call.action.sources"],
        max_output_tokens: config.maxOutputTokens,
        store: false
    };
    // Each search or page visit is a billed tool call, so cap them per report.
    if (maxSearches) body.max_tool_calls = maxSearches;
    // No temperature: OpenAI's reasoning models do not take sampling settings.
    if (config.openaiEffort) body.reasoning = { effort: config.openaiEffort };
    // A schema makes the reply parse every time instead of hoping for bare JSON.
    if (schema) body.text = { format: { type: "json_schema", name: "research", schema, strict: true } };
    return body;
}

// Runs one web-grounded OpenAI Responses request and returns the shared research result shape.
async function runOpenAIResearch(config, prompt, { maxSearches, allowedDomains, schema, fetchImpl = fetch } = {}) {
    let response;
    let data;
    try {
        response = await fetchImpl(`${API_BASE}/responses`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
            body: JSON.stringify(requestBody(config, prompt, maxSearches, allowedDomains, schema)),
            signal: AbortSignal.timeout(config.requestTimeoutMs)
        });
        data = await response.json();
    } catch (error) {
        const timedOut = error.name === "TimeoutError" || error.name === "AbortError";
        return { ok: false, kind: timedOut ? "timeout" : "network", message: timedOut ? "timeout" : error.message };
    }

    const output = Array.isArray(data?.output) ? data.output : [];
    const usage = mapUsage(data?.usage, output);
    const sources = collectSources(output);
    const queries = collectQueries(output);

    if (!response.ok) return { ok: false, ...classifyResponse(response.status, data), usage, sources, queries };
    if (data?.status === "failed") {
        const message = providerMessage({ error: data.error });
        const kind = isQuotaError(undefined, data.error) ? "quota" : "provider_error";
        return { ok: false, kind, status: response.status, message, usage, sources, queries };
    }

    const text = output
        .filter((item) => item?.type === "message" && Array.isArray(item.content))
        .flatMap((item) => item.content)
        .filter((part) => part?.type === "output_text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("");
    return {
        ok: true,
        text,
        truncated: data?.status === "incomplete" && data?.incomplete_details?.reason === "max_output_tokens",
        sources,
        queries,
        grounded: usage?.webSearchRequests > 0 || sources.length > 0,
        usage
    };
}

// One small request without tools whose reply must match `schema`; returns the
// parsed object and adds its tokens to `usage`. Throws on any failure.
async function runOpenAIJson(config, prompt, schema, { timeoutMs = 12000, usage = null, fetchImpl = fetch } = {}) {
    const response = await fetchImpl(`${API_BASE}/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify({
            model: config.model,
            input: prompt,
            max_output_tokens: 1000,
            store: false,
            reasoning: { effort: config.openaiEffort === "none" ? "none" : "low" },
            text: { format: { type: "json_schema", name: "answer", schema, strict: true } }
        }),
        signal: AbortSignal.timeout(timeoutMs)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(providerMessage(data, response.status));
    const output = Array.isArray(data?.output) ? data.output : [];
    const used = mapUsage(data?.usage, output);
    if (usage && used) {
        for (const field of ["promptTokenCount", "candidatesTokenCount", "thoughtsTokenCount", "totalTokenCount"]) usage[field] = (usage[field] || 0) + used[field];
    }
    const text = output
        .filter((item) => item?.type === "message" && Array.isArray(item.content))
        .flatMap((item) => item.content)
        .filter((part) => part?.type === "output_text")
        .map((part) => part.text)
        .join("");
    return JSON.parse(text);
}

// Checks an OpenAI key for the admin page. Looking up the model is free and proves
// the key works and can use the model; it does not prove the account has credit.
// `research` also runs one tiny web-search request, the same shape research uses,
// which is where an empty balance shows up.
async function testOpenAIKey(apiKey, model, { research = false, fetchImpl = fetch } = {}) {
    const headers = { Authorization: `Bearer ${apiKey}` };
    try {
        const response = await fetchImpl(`${API_BASE}/models/${encodeURIComponent(model)}`, { headers, signal: AbortSignal.timeout(10000) });
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            return { valid: false, reachable: true, status: response.status, message: providerMessage(data, response.status).slice(0, 300) };
        }
    } catch (error) {
        return { valid: false, reachable: false, message: "OpenAI could not be reached to check the key" };
    }
    if (!research) return { valid: true };

    const result = await runOpenAIResearch({
        apiKey,
        model,
        openaiEffort: "low",
        maxOutputTokens: 2000,
        requestTimeoutMs: 60000
    }, "Search the web for one SaaS boilerplate on CodeCanyon and reply with its name only.", { maxSearches: 2, fetchImpl });
    if (result.kind === "timeout" || result.kind === "network") {
        return { valid: false, reachable: false, research: false, message: "OpenAI could not be reached to run a research test" };
    }
    if (!result.ok) {
        const reason = result.kind === "quota" ? `no credit or over a usage limit (${result.message})` : result.message;
        return { valid: false, reachable: true, research: false, status: result.status, message: `Key works, but research requests fail: ${reason}`.slice(0, 400) };
    }
    if (!result.usage?.webSearchRequests) {
        return { valid: false, reachable: true, research: false, message: "Key works, but the test request ran no web search" };
    }
    return { valid: true, research: true };
}

module.exports = { runOpenAIResearch, runOpenAIJson, testOpenAIKey, classifyResponse };
