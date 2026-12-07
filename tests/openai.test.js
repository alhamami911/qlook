"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { runOpenAIResearch, testOpenAIKey } = require("../server/providers/openai");

const config = { apiKey: "sk-test-only-key", model: "gpt-6-luna", openaiEffort: "low", maxOutputTokens: 4096, requestTimeoutMs: 5000 };

function reply(data, status = 200) {
    return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function message(text, annotations = []) {
    return { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations }] };
}

const cite = (url, title) => ({ type: "url_citation", url, title, start_index: 0, end_index: 5 });

test("maps a Responses reply to text, de-duplicated sources, queries and usage", async () => {
    let sent;
    const fetchImpl = async (url, options) => {
        sent = { url, options, body: JSON.parse(options.body) };
        return reply({
            status: "completed",
            output: [
                { type: "reasoning", id: "rs_1", summary: [] },
                { type: "web_search_call", status: "completed", action: { type: "search", query: "crm boilerplate", sources: [{ type: "url", url: "https://a.example/" }, { type: "url", url: "https://b.example/" }, { type: "url", url: "oai-weather" }] } },
                { type: "web_search_call", status: "completed", action: { type: "open_page", url: "https://c.example/" } },
                message("Part one. ", [cite("https://a.example/", "A product"), cite("https://a.example/", "A product again")]),
                message("Part two.", [cite("https://d.example/", "D product")])
            ],
            usage: { input_tokens: 1200, output_tokens: 800, output_tokens_details: { reasoning_tokens: 300 }, total_tokens: 2000 }
        });
    };
    const result = await runOpenAIResearch(config, "find products", { maxSearches: 6, fetchImpl });

    assert.equal(sent.url, "https://api.openai.com/v1/responses");
    assert.equal(sent.options.headers.Authorization, "Bearer sk-test-only-key");
    assert.deepEqual(sent.body.tools, [{ type: "web_search" }]);
    assert.equal(sent.body.input, "find products");
    assert.equal(sent.body.max_output_tokens, 4096);
    assert.equal(sent.body.max_tool_calls, 6);
    assert.equal(sent.body.store, false);
    assert.equal(sent.body.temperature, undefined);

    assert.equal(result.ok, true);
    assert.equal(result.text, "Part one. Part two.");
    assert.equal(result.truncated, false);
    assert.equal(result.grounded, true);
    assert.deepEqual(result.sources, [
        { uri: "https://a.example/", title: "A product" },
        { uri: "https://d.example/", title: "D product" },
        { uri: "https://b.example/", title: undefined },
        { uri: "https://c.example/", title: undefined }
    ]);
    assert.deepEqual(result.queries, ["crm boilerplate"]);
    assert.deepEqual(result.usage, { promptTokenCount: 1200, candidatesTokenCount: 500, thoughtsTokenCount: 300, totalTokenCount: 2000, webSearchRequests: 2 });
});

test("an answer cut off at max_output_tokens is marked truncated", async () => {
    const fetchImpl = async () => reply({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [message("{\"summary\": \"cut")],
        usage: { input_tokens: 10, output_tokens: 4096, total_tokens: 4106 }
    });
    const result = await runOpenAIResearch(config, "x", { fetchImpl });
    assert.equal(result.ok, true);
    assert.equal(result.truncated, true);
    assert.equal(result.grounded, false);
});

test("sorts OpenAI failures into quota, auth, provider, timeout and network", async () => {
    const run = (fetchImpl) => runOpenAIResearch(config, "x", { fetchImpl });
    const error = (code, type, text = "error") => ({ error: { message: text, type, param: null, code } });

    assert.equal((await run(async () => reply(error("insufficient_quota", "insufficient_quota"), 429))).kind, "quota");
    assert.equal((await run(async () => reply(error("rate_limit_exceeded", "requests"), 429))).kind, "quota");
    assert.equal((await run(async () => reply(error("insufficient_quota", "insufficient_quota"), 400))).kind, "quota");

    const auth = await run(async () => reply(error("invalid_api_key", "invalid_request_error", "Incorrect API key provided"), 401));
    assert.equal(auth.kind, "auth");
    assert.equal(auth.status, 401);
    assert.match(auth.message, /Incorrect API key/);

    const bad = await run(async () => reply(error(null, "invalid_request_error", "Unsupported parameter"), 400));
    assert.equal(bad.kind, "provider_error");
    assert.equal(bad.message, "Unsupported parameter");

    const failed = await run(async () => reply({ status: "failed", error: { code: "server_error", message: "Something broke" }, output: [] }));
    assert.equal(failed.ok, false);
    assert.equal(failed.kind, "provider_error");

    const timeout = await run(async () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); });
    assert.equal(timeout.kind, "timeout");
    const network = await run(async () => { throw new TypeError("fetch failed"); });
    assert.equal(network.kind, "network");
});

test("key check looks up the model for free; the full test runs one web search", async () => {
    const calls = [];
    const fetchImpl = async (url, options) => {
        calls.push({ url, method: options.method || "GET", auth: options.headers.Authorization });
        if (options.headers.Authorization !== "Bearer sk-good-key-0123456789abcdef") {
            return reply({ error: { message: "Incorrect API key provided", type: "invalid_request_error", code: "invalid_api_key" } }, 401);
        }
        if (url.endsWith("/responses")) {
            return reply({ error: { message: "You exceeded your current quota", type: "insufficient_quota", code: "insufficient_quota" } }, 429);
        }
        return reply({ id: "gpt-6-luna", object: "model" });
    };

    const wrong = await testOpenAIKey("sk-bad", "gpt-6-luna", { fetchImpl });
    assert.equal(wrong.valid, false);
    assert.equal(wrong.reachable, true);
    assert.equal(wrong.status, 401);
    assert.equal(calls[0].url, "https://api.openai.com/v1/models/gpt-6-luna");

    assert.deepEqual(await testOpenAIKey("sk-good-key-0123456789abcdef", "gpt-6-luna", { fetchImpl }), { valid: true });
    assert.ok(!calls.some((call) => call.url.endsWith("/responses")), "saving a key costs nothing");

    const noCredit = await testOpenAIKey("sk-good-key-0123456789abcdef", "gpt-6-luna", { research: true, fetchImpl });
    assert.equal(noCredit.valid, false);
    assert.equal(noCredit.research, false);
    assert.match(noCredit.message, /research requests fail: no credit/);

    const offline = await testOpenAIKey("sk-good-key-0123456789abcdef", "gpt-6-luna", { fetchImpl: async () => { throw new TypeError("fetch failed"); } });
    assert.deepEqual(offline, { valid: false, reachable: false, message: "OpenAI could not be reached to check the key" });
});
