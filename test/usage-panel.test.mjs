import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { UsageLedger } from "../usage-ledger.mjs";

const source = await readFile(new URL("../usage-panel.js", import.meta.url), "utf8");
const selection = { provider: "meta", model: "fixture" };
const flush = () => new Promise(resolve => setImmediate(resolve));
function setup(t, respond) {
    const { window } = new JSDOM('<details id="usage-section"><summary>Usage and costs</summary><div id="usage-panel"></div></details>');
    t.after(() => window.close());
    const app = { document: window.document };
    vm.runInNewContext(source, app);
    const context = { executionMode: "extension", connected: true, settings: selection, sessionId: randomUUID(), jobs: [] };
    const calls = [];
    const command = async (method, payload) => {
        calls.push({ method, payload });
        return { usage: await respond(method, payload) };
    };
    const module = app.TabPilotUsagePanel({ command, getContext: () => context });
    const $ = id => window.document.getElementById("usage-" + id);
    const input = (id, value) => {
        $(id).value = value;
        $(id).dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    return { $, context, calls, module, input };
}

test("usage report loads on demand, resolves task names safely and recalculates estimates after pricing", async t => {
    const ledger = new UsageLedger(), owner = randomUUID(), id = randomUUID();
    const meter = ledger.begin(owner, { ...selection, kind: "chat", id });
    await meter.wrap({ getResponse: async () => ({ usage: { inputTokens: 2000, outputTokens: 1000 } }) }).getResponse({});
    await meter.finish("completed");
    const ui = setup(t, (method, { executionMode, ...input }) =>
        method === "usage-settings" ? ledger.configure(owner, input) : ledger.report(owner));
    const { $, context, calls, module, input } = ui;
    context.jobs = [{ id, prompt: "Read this page <img src='unsafe'>" }];
    module.sync();
    assert.equal(calls.length, 0);
    $("section").open = true;
    module.sync(true);
    await flush();
    assert.equal($("report").hidden, false);
    assert.match($("models").textContent, /meta · fixture/);
    assert.match($("tasks").textContent, /Read this page <img/);
    assert.equal($("tasks").querySelector("img"), null);
    assert.match($("performance").textContent, /1\/1 completed \(100%\)/);
    assert.match($("warning").textContent, /Add rates/);
    input("input", "1.5");
    input("output", "2");
    input("monthly", "1");
    $("refresh").click();
    await flush();
    assert.equal($("input").value, "1.5");
    $("save").click();
    await flush();
    assert.equal(calls.at(-1).method, "usage-settings");
    assert.deepEqual(structuredClone(calls.at(-1).payload), { executionMode: "extension", ...selection, inputUsd: 1.5, outputUsd: 2, monthlyUsd: 1, dailyUsd: null });
    assert.match($("save-status").textContent, /saved/);
    assert.match($("models").textContent, /\$0.005/);
    assert.equal($("totals").querySelector("progress").value, 0.005);
    assert.equal($("warning").textContent, "");
});

test("usage panel drops stale responses and clears task rows when the active runtime changes", async t => {
    const stale = Promise.withResolvers(), ledger = new UsageLedger();
    const report = await ledger.report(randomUUID());
    const { $, module, context } = setup(t, (_method, payload) =>
        payload.executionMode === "extension" ? stale.promise : report);
    $("section").open = true;
    module.sync();
    context.executionMode = "bridge";
    module.sync();
    await flush();
    stale.resolve({ ...report, blocked: "Stale profile" });
    await flush();
    assert.equal($("scope").textContent, "Developer server");
    assert.equal($("warning").textContent, "");
    context.connected = false;
    module.sync();
    assert.equal($("report").hidden, true);
    assert.equal($("tasks").textContent, "");
    assert.match($("status").textContent, /Connect/);
});
