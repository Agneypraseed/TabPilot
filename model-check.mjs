import { Agent, MaxTurnsExceededError, Runner, tool } from "@openai/agents";
import { z } from "zod";
import { PROVIDER_KEYS } from "./agent-models.mjs";

const selection = z.object({
    provider: z.enum(Object.keys(PROVIDER_KEYS)),
    model: z.string().trim().min(1).max(150)
});
const bridgeCheck = selection.extend({ executionMode: z.literal("bridge") }).strict();
const extensionCheck = selection.extend({
    executionMode: z.literal("extension"),
    apiKey: z.string().trim().min(1).max(4000).optional(),
    compatibleBaseUrl: z.string().trim().min(1).max(4000).optional()
}).strict();

// Use the same destination check for a one-off test and a saved configuration.
export function validateExtensionEndpoint(address, saved, useSavedKey) {
    let url;
    try { url = new URL(address); } catch { /* Report a fixed error without echoing the URL. */ }
    if (url?.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
        throw new Error("Use an HTTPS compatible API URL without credentials, query, or fragment. Local endpoints are available in Developer bridge mode.");
    }
    if (useSavedKey && (!saved || new URL(saved).href.replace(/\/+$/, "") !== url.href.replace(/\/+$/, ""))) {
        throw new Error("Enter the API key again for the new compatible API URL.");
    }
}

function checkEnvironment(payload, env, mode) {
    const parsed = (mode === "extension" ? extensionCheck : bridgeCheck).safeParse(payload);
    if (!parsed.success) throw new Error("Check the provider, model ID and execution mode before testing.");
    const { provider, model, apiKey, compatibleBaseUrl } = parsed.data;
    const key = PROVIDER_KEYS[provider];
    const values = { AGENT_PROVIDER: provider, AGENT_MODEL: model, [key]: apiKey ?? env[key]?.trim() };
    if (!values[key]) throw new Error(mode === "extension" ? "Enter an API key to test this model." : `Set ${key} in .env.local and restart the developer server.`);
    if (provider === "openai-compatible") {
        values.COMPATIBLE_BASE_URL = compatibleBaseUrl ?? env.COMPATIBLE_BASE_URL;
        if (mode === "extension") validateExtensionEndpoint(values.COMPATIBLE_BASE_URL, env.COMPATIBLE_BASE_URL, !apiKey);
        else if (!values.COMPATIBLE_BASE_URL) throw new Error("Set COMPATIBLE_BASE_URL in .env.local and restart the developer server.");
    }
    return values;
}

// Never pass model output, provider errors or request details back to Settings.
function failureMessage(error) {
    if (error instanceof MaxTurnsExceededError) return "The model did not finish the tool test in two turns.";
    switch (error?.status ?? error?.statusCode) {
        case 401: case 403: return "Access denied. Check the API key and model permissions.";
        case 404: return "Model or endpoint unavailable. Check the model ID and API URL.";
        case 429: return "Rate or usage limit reached. Check the provider quota or try again later.";
        case 400: case 422: return "Request rejected. Check the model ID and tool calling support.";
        default: return "Could not complete the test. Check the connection and provider settings.";
    }
}

export async function checkModel(payload, { env, executionMode, configureModel }) {
    const values = checkEnvironment(payload, env, executionMode);
    const start = Date.now();
    const result = (ok, message) => ({ ok, message, elapsedMs: Date.now() - start });
    const controller = new AbortController();
    let configured, timer;
    try {
        configured = await configureModel(values);
        const reference = "TP-" + crypto.randomUUID().slice(0, 8).toUpperCase();
        let reads = 0;
        const card = tool({
            name: "read_test_card", description: "Read a test card and return its reference.",
            parameters: z.object({ color: z.enum(["blue"]) }).strict(),
            execute: async () => { reads++; return reference; }
        });
        const agent = new Agent({
            name: "Model check", model: configured.model,
            modelSettings: { ...configured.modelSettings, maxTokens: 1024 }, tools: [card]
        });
        const runner = new Runner({ tracingDisabled: true, modelSettings: { parallelToolCalls: false } });
        const run = runner.run(agent, "Call read_test_card once with color blue. Reply with only the exact reference returned by the tool.",
            { maxTurns: 2, signal: controller.signal });
        // A slow provider must not outlive the extension host's command deadline.
        const response = await Promise.race([run, new Promise((_, reject) => {
            timer = setTimeout(() => { controller.abort(); reject(controller.signal.reason); }, 20000);
        })]);
        if (!reads) return result(false, "The model replied without calling the tool. Choose a tool-capable model.");
        if (reads !== 1) return result(false, "The model repeated the tool call. Try another model.");
        if (!String(response.finalOutput).includes(reference)) {
            return result(false, "The model called the tool but did not return the expected reference.");
        }
        return result(true, "Tool call and response verified.");
    } catch (error) {
        return result(false, controller.signal.aborted ? "The test timed out after 20 seconds. Try again." : failureMessage(error));
    } finally {
        clearTimeout(timer);
        try { await configured?.close(); } catch { /* Cleanup errors may contain provider details. */ }
    }
}
