import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { basename, dirname, join, resolve } from "node:path";
import { WebSocket } from "ws";
import { Usage } from "@openai/agents";
import { IDBFactory } from "fake-indexeddb";
import { UsageLedger, UsageLimitError } from "../usage-ledger.mjs";
import { FileUsageStorage } from "../usage-storage.mjs";
import { createExtensionRuntime } from "../extension-runtime.mjs";
import { ExtensionDatabaseStorage } from "../extension-database.mjs";
import { createBridge } from "../server.mjs";
import { TaskManager } from "../task-manager.mjs";

const selection = { provider: "meta", model: "fixture" };
const rates = { ...selection, inputUsd: 2, outputUsd: 4, dailyUsd: null, monthlyUsd: null };
const usage = { inputTokens: 1000, outputTokens: 250 };
const model = { getResponse: async () => ({ usage }) };
const info = (item = {}) => ({ id: randomUUID(), kind: "chat", ...selection, ...item });
const inMemory = () => ({
    data: {},
    async get(key) { return { [key]: structuredClone(this.data[key]) }; },
    async set(items) { Object.assign(this.data, structuredClone(items)); }
});

test("usage keeps task and model totals across concurrent calls, restarts and rate edits while isolating profiles", async () => {
    const storage = inMemory(), owner = randomUUID();
    let time = Date.now();
    const ledger = new UsageLedger({ storage, now: () => time });
    const a = ledger.begin(owner, info()), b = ledger.begin(owner, info({ provider: "openai", model: "fixture", kind: "research" }));
    await Promise.all([a.wrap(model).getResponse({ input: "private-prompt" }), a.wrap(model).getResponse({}), b.wrap(model).getResponse({})]);
    time += 1200;
    await Promise.all([a.finish("completed"), b.finish("failed")]);
    await a.finish("completed");
    const first = await ledger.report(owner);
    assert.equal(first.month.unpriced, true);
    assert.equal(first.recent.length, 2);
    assert.equal(first.recent.find(row => row.provider === "meta").calls, 2);
    assert.deepEqual(first.month, { completed: 1, finished: 2, durationMs: 1200, inputTokens: 3000, outputTokens: 750,
        calls: 3, usd: 0, unpriced: true, missing: 0 });
    assert.deepEqual(first.month, first.today);
    await ledger.configure(owner, rates);
    await ledger.configure(owner, { ...rates, provider: "openai", inputUsd: 1 });
    const reopened = new UsageLedger({ storage, now: () => time });
    const priced = await reopened.report(owner);
    assert.equal(priced.month.usd, 0.008);
    assert.equal(priced.month.unpriced, false);
    assert.equal(priced.models.length, 2);
    assert.equal(priced.recent.find(row => row.kind === "research").usd, 0.002);
    assert.equal((await reopened.report(randomUUID())).month.calls, 0);
    assert.doesNotMatch(JSON.stringify(storage.data), /private-prompt/);
    assert.throws(() => ledger.configure(owner, { ...rates, inputUsd: null }), /both/);
    assert.throws(() => ledger.configure(owner, { ...rates, dailyUsd: -2 }), /positive/);
    assert.throws(() => ledger.configure(owner, { ...rates, apiKey: "ignored" }), /valid/);
});

test("daily and monthly limits block future calls across tasks until the local period rolls over", async () => {
    const owner = randomUUID();
    let now = new Date(2026, 0, 30, 23, 58).getTime(), sent = 0;
    const ledger = new UsageLedger({ now: () => now });
    await ledger.configure(owner, { ...rates, dailyUsd: 0.003, monthlyUsd: 0.006 });
    const send = async () => {
        const meter = ledger.begin(owner, info());
        await meter.wrap({ async getResponse() { sent++; return { usage }; } }).getResponse({});
        await meter.finish("completed");
    };
    await send();
    await assert.rejects(send(), error => error instanceof UsageLimitError && /Daily/.test(error.message));
    assert.equal(sent, 1);
    now += 180000;
    const next = await ledger.report(owner);
    assert.equal(next.today.usd, 0);
    assert.equal(next.month.usd, 0.003);
    await send();
    await ledger.configure(owner, { ...rates, monthlyUsd: 0.006 });
    await assert.rejects(send(), /Monthly/);
    assert.equal(sent, 2);
    now = new Date(2026, 1, 1, 0, 1).getTime();
    await send();
    assert.equal(sent, 3);
    const month = await ledger.report(owner);
    assert.equal(month.month.usd, 0.003);
    assert.equal(month.recent.length, 3);
});

test("missing rates or unreported token counts cannot silently bypass a configured limit", async () => {
    const owner = randomUUID(), ledger = new UsageLedger();
    const meter = ledger.begin(owner, info());
    await meter.wrap(model).getResponse({});
    await ledger.configure(owner, { ...rates, inputUsd: null, outputUsd: null, dailyUsd: 1 });
    await assert.rejects(meter.wrap(model).getResponse({}), /unpriced/);
    await ledger.configure(owner, { ...rates, dailyUsd: 1 });
    const different = ledger.begin(owner, info({ ...selection, model: "new" }));
    await assert.rejects(different.wrap(model).getResponse({}), /Set rates/);
    await meter.wrap({ getResponse: async () => ({ usage: new Usage({ requests: 1 }) }) }).getResponse({});
    await assert.rejects(meter.wrap(model).getResponse({}), /Token counts/);
    const report = await ledger.configure(owner, rates);
    assert.equal(report.month.missing, 1);
    assert.equal(report.blocked, "");
    await meter.wrap(model).getResponse({});
    await meter.finish("completed");
    assert.equal((await ledger.report(owner)).month.calls, 3);
});

test("provider rollups group distinct models and late responses preserve a timed-out outcome", async () => {
    let now = Date.now();
    const owner = randomUUID(), ledger = new UsageLedger({ now: () => now });
    const first = ledger.begin(owner, info()), second = ledger.begin(owner, info({ model: "alternate", kind: "comparison" }));
    await first.wrap(model).getResponse({});
    await first.finish("completed");
    const started = Promise.withResolvers(), pending = Promise.withResolvers();
    const delayed = second.wrap({ async getResponse() { started.resolve(); return pending.promise; } });
    const late = delayed.getResponse({});
    await started.promise;
    now += 22000;
    await second.finish("failed");
    now += 1000;
    pending.resolve({ usage });
    await late;
    const report = await ledger.report(owner);
    assert.equal(report.models.length, 2);
    assert.equal(report.providers.length, 1);
    assert.equal(report.providers[0].month.calls, 2);
    assert.equal(report.providers[0].month.finished, 2);
    assert.equal(report.providers[0].month.completed, 1);
    assert.equal(report.recent[0].durationMs, 22000);
    assert.equal(report.recent[0].status, "failed");
    await assert.rejects(delayed.getResponse({}), /closed/);
});

test("storage failure preserves the latest result and blocks another model call until accounting can be saved", async () => {
    const storage = inMemory(), owner = randomUUID(), ledger = new UsageLedger({ storage });
    await ledger.configure(owner, rates);
    const original = storage.set;
    storage.set = async () => { throw new Error("private diagnostic"); };
    const meter = ledger.begin(owner, info()), wrapped = meter.wrap(model);
    assert.deepEqual(await wrapped.getResponse({}), { usage });
    await assert.rejects(wrapped.getResponse({}), /Could not save usage/);
    await assert.rejects(ledger.configure(owner, { ...rates, dailyUsd: 1 }), /Could not save usage/);
    const unsaved = await ledger.report(owner);
    assert.equal(unsaved.unsaved, true);
    assert.equal(unsaved.dailyUsd, null);
    assert.equal(unsaved.month.calls, 1);
    storage.set = original;
    await wrapped.getResponse({});
    await meter.finish("completed");
    const reloaded = await new UsageLedger({ storage }).report(owner);
    assert.equal(reloaded.month.calls, 2);
    assert.equal(reloaded.unsaved, false);
});

test("details are bounded while monthly usage and task counts keep accumulating", async () => {
    const owner = randomUUID(), ledger = new UsageLedger();
    for (let index = 0; index < 105; index++) {
        const meter = ledger.begin(owner, info());
        await meter.wrap(model).getResponse({});
        await meter.finish("completed");
    }
    const report = await ledger.report(owner);
    assert.equal(report.recent.length, 100);
    assert.equal(report.month.calls, 105);
    assert.equal(report.month.finished, 105);
});

test("extension meters real SDK tool rounds once and persists spending limits in IndexedDB", async t => {
    const indexedDB = new IDBFactory(), name = randomUUID(), profileId = randomUUID();
    let sent = 0;
    const rpc = async (operation, payload) => {
        if (operation === "browser" && payload.method === "tabs") return [{ id: 8, title: "Test", url: "https://example.com/" }];
        if (operation === "storage-get") return {};
        throw new Error("Unexpected RPC " + operation);
    };
    const configure = async () => ({
        model: { async getResponse() {
            sent++;
            const output = sent === 1 ? { type: "function_call", callId: "finish", name: "complete_task",
                arguments: JSON.stringify({ summary: "Done", evidence: "Read a test" }) } :
                { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done" }] };
            return { usage: new Usage({ requests: 1, ...usage }), output: [output] };
        } },
        close: async () => {}
    });
    const open = () => createExtensionRuntime({ rpc, configure, dataStorage: new ExtensionDatabaseStorage({ indexedDB, name }), profileId, scope: randomUUID() });
    const run = async runtime => {
        await runtime.command("start", { tabId: 8, prompt: "Check my private-fixture", mode: "browser" });
        await Promise.all([...runtime.manager.executions.values()]);
    };
    const mode = { executionMode: "extension" };
    const runtime = await open();
    const { provider, model } = runtime.snapshot().settings;
    await runtime.command("usage-settings", { ...mode, ...rates, provider, model, dailyUsd: 0.006 });
    await run(runtime);
    const { usage: report } = await runtime.command("usage-report", mode);
    assert.equal(report.today.usd, 0.006);
    assert.equal(report.today.calls, 2);
    assert.equal(report.today.completed, 1);
    assert.equal(report.recent[0].id, runtime.snapshot().jobs[0].id);
    assert.doesNotMatch(JSON.stringify(report), /private-fixture/);
    await runtime.close();
    const reopened = await open();
    t.after(() => reopened.close());
    await assert.rejects(reopened.command("usage-report", { executionMode: "bridge" }), /mode changed/);
    await run(reopened);
    assert.equal(sent, 2);
    assert.match(reopened.snapshot().jobs.find(job => job.status === "failed").summary, /Daily/);
    assert.equal((await reopened.command("usage-report", mode)).usage.month.calls, 2);
});

test("paired server routes profile-specific analysis usage and persists rates and counters on disk", { timeout: 10000 }, async t => {
    const root = fileURLToPath(new URL("../.tabpilot/", import.meta.url));
    await mkdir(root, { recursive: true });
    const directory = resolve(await mkdtemp(join(root, "usage-test-")));
    const storage = new FileUsageStorage(directory), profileId = randomUUID();
    const manager = new TaskManager({ store: { load: async () => [] }, browser: async () => [], usageStorage: storage, autoTick: false });
    const token = "b".repeat(64), bridge = createBridge({ token, agentService: manager });
    t.after(async () => {
        await bridge.close();
        assert.equal(dirname(directory), resolve(root));
        assert.ok(basename(directory).startsWith("usage-test-"));
        await rm(directory, { recursive: true, force: true });
    });
    await new Promise(resolve => bridge.server.listen(0, "127.0.0.1", resolve));
    const socket = new WebSocket(`ws://127.0.0.1:${bridge.server.address().port}/extension`, { origin: "chrome-extension://" + "a".repeat(32) });
    await once(socket, "open");
    const ready = once(socket, "message");
    socket.send(JSON.stringify({ type: "authenticate", token, profileId, historyScope: randomUUID() }));
    await ready;
    const send = (method, input) => new Promise(resolve => {
        const id = randomUUID();
        const listener = raw => {
            const message = JSON.parse(raw);
            if (message.id !== id) return;
            socket.off("message", listener);
            resolve(message);
        };
        socket.on("message", listener);
        socket.send(JSON.stringify({ type: "agent-request", id, method, payload: { executionMode: "bridge", ...input } }));
    });
    assert.equal((await send("usage-settings", rates)).ok, true);
    assert.equal((await send("usage-settings", { ...rates, extra: "invalid" })).ok, false);
    await manager.withMeteredModel({ ...selection, kind: "comparison" }, model, async current => {
        await Promise.all([current.getResponse({}), current.getResponse({})]);
    });
    const response = await send("usage-report");
    assert.equal(response.state, undefined);
    assert.equal(response.usage.month.usd, 0.006);
    assert.equal(response.usage.recent[0].kind, "comparison");
    const restored = await new UsageLedger({ storage }).report(profileId);
    assert.deepEqual(restored, response.usage);
    socket.close();
});
