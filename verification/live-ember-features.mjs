// Opt-in, billable end-to-end test. Run from the checkout after build:extension.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";
import WebSocket from "ws";

const model = "muse-ember-1.1";
const key = (process.env.META_API_KEY || parseEnv(await readFile(".env.local", "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    throw error;
})).META_API_KEY)?.trim();
if (!key) throw new Error("Set META_API_KEY before running live verification.");
const executable = process.env.TABPILOT_BROWSER || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const scratch = resolve(".tabpilot");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(join(scratch, "ember-test-"));
const extension = join(root, "addon"), downloads = join(root, "downloads");
const code = randomUUID().slice(0, 6);
const target = randomUUID().slice(0, 8);
const events = [];
const server = createServer((req, res) => {
    if (req.url.startsWith("/event/")) {
        events.push(req.url.slice(7));
        res.writeHead(204).end();
        return;
    }
    const birch = req.url === "/birch", second = req.url === "/more";
    const shop = birch ? "Birch" : "Maple";
    const chair = ["Chair", "73", "€79", "Monday"];
    const rows = second ? [["Lamp", "57", "€32", "Friday"], chair] :
        [["Desk", "42", birch ? "€179" : "€199", "Tuesday"], chair, chair];
    res.setHeader("Content-Type", "text/html;charset=utf-8");
    res.end(`<!doctype html><title>${shop} shop</title><h1>${shop} sale</h1>
      <details><summary>Expired offers</summary>Old price €999</details>
      <table><thead><tr><th>Product</th><th>SKU</th><th>Price</th><th>Delivery</th></tr></thead>
      <tbody>${rows.map(row => "<tr>" + row.map(value => "<td>" + value + "</td>").join("") + "</tr>").join("")}</tbody></table>
      ${second ? "<p>End of catalog</p>" : '<a href="/more">Next page</a>'}
      <p><label>Sample label <input id="label"></label> <button id="preview">Preview label</button></p>
      <p id="result"></p>
      <script>
        const notify = event => fetch("/event/" + event);
        new MutationObserver(records => {
          if (records.some(r => Array.from(r.addedNodes).some(n => n.localName === "tabpilot-pointer"))) notify("highlight");
        }).observe(document.documentElement, {childList:true});
        document.querySelector("#preview").onclick = () => {
          if (document.querySelector("#label").value === "${code}") {
            document.querySelector("#result").textContent = "Reference ${target}";
            notify("verified");
          }
        };
      </script>`);
});

async function until(label, fn, ms = 10000) {
    const end = Date.now() + ms;
    do {
        const value = await fn();
        if (value) return value;
        await delay(120);
    } while (Date.now() < end);
    throw new Error("Timed out waiting for " + label);
}

const sockets = [];
async function connect(address) {
    const socket = new WebSocket(address);
    sockets.push(socket);
    await once(socket, "open");
    const pending = new Map();
    let id = 0;
    socket.on("message", raw => {
        const reply = JSON.parse(raw);
        const request = pending.get(reply.id);
        if (!request) return;
        pending.delete(reply.id);
        clearTimeout(request.timer);
        if (reply.error) request.reject(new Error("Browser command failed"));
        else request.resolve(reply.result);
    });
    return (method, params = {}) => new Promise((resolve, reject) => {
        const sequence = ++id;
        const timer = setTimeout(() => {
            pending.delete(sequence);
            reject(new Error("Timed out in " + method));
        }, 35000);
        pending.set(sequence, { resolve, reject, timer });
        socket.send(JSON.stringify({ id: sequence, method, params }));
    });
}

let child, browser;
async function startBrowser() {
    // Copy only public extension assets. A fresh public key gives this test a known ID.
    await mkdir(join(extension, "vendor"), { recursive: true });
    await mkdir(downloads);
    for (const name of (await readdir(".")).filter(file => /\.(?:html|css|js)$/.test(file)))
        await copyFile(name, join(extension, name));
    for (const name of ["marked.js", "purify.js", "extension-runtime.js", "notification-network.js"])
        await copyFile("vendor/" + name, join(extension, "vendor", name));
    const der = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" });
    const id = createHash("sha256").update(der).digest("hex").slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
    await writeFile(join(extension, "manifest.json"), JSON.stringify({
        ...JSON.parse(await readFile("manifest.json", "utf8")), key: der.toString("base64")
    }));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + server.address().port;
    const profile = join(root, "profile");
    child = spawn(executable, ["--headless=new", "--remote-debugging-port=0", "--disable-background-networking",
        "--no-first-run", "--disable-default-apps", "--disable-sync", "--user-data-dir=" + profile,
        "--disable-extensions-except=" + extension, "--load-extension=" + extension, base + "/maple"],
    { windowsHide: true, stdio: "ignore", env: { ...process.env, META_API_KEY: undefined } });
    await once(child, "spawn");
    const port = (await until("test browser", () => readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => null))).split(/\r?\n/)[0];
    const json = path => fetch("http://127.0.0.1:" + port + "/json/" + path).then(r => r.json());
    browser = await connect((await json("version")).webSocketDebuggerUrl);
    await browser("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
    await browser("Target.createTarget", { url: base + "/birch" });
    const url = "chrome-extension://" + id + "/sidepanel.html";
    const { targetId } = await browser("Target.createTarget", { url });
    const panel = await until("test extension", async () => (await json("list")).find(t => t.id === targetId && t.url === url));
    return { cdp: await connect(panel.webSocketDebuggerUrl), base, url };
}

async function verify() {
    const { cdp, base, url } = await startBrowser();
    const evaluate = async expression => {
        const { result, exceptionDetails } = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
        if (exceptionDetails) throw new Error("Panel script failed during verification");
        return result.value;
    };
    const el = selector => "document.querySelector(" + JSON.stringify(selector) + ")";
    const click = selector => evaluate(el(selector) + ".click()");
    const text = selector => evaluate(el(selector) + ".innerText");
    const input = (selector, value, event = "input") =>
        evaluate(`(el=>{el.value=${JSON.stringify(value)};el.dispatchEvent(new Event("${event}",{bubbles:true}))})(${el(selector)})`);
    const command = (method, payload = {}) => evaluate(`chrome.runtime.sendMessage(${JSON.stringify({
        type: "tabpilot:agent", method, payload
    })})`);
    const report = async () => (await command("usage-report", { executionMode: "extension" })).usage;
    const state = async () => (await command("state")).state;
    await until("ready workspace", () => evaluate(`document.readyState==="complete" && document.querySelector("#target-tab")?.options.length===2 && document.querySelector("#connection-label").innerText==="In browser"`), 20000);
    const tabs = await evaluate("chrome.tabs.query({}).then(tabs=>tabs.filter(t=>/^https?:/.test(t.url)).map(({id,url})=>({id,url})))");
    assert.deepEqual(tabs.map(t => t.url).sort(), [base + "/birch", base + "/maple"]);
    const maple = tabs.find(t => t.url.endsWith("/maple")).id;
    await input("#target-tab", String(maple), "change");
    await click("#settings-button");
    await input("#provider", "meta", "change");
    await click("#meta-ember");
    await input("#max-task-turns", "9");
    await input("#max-turns", "9");
    assert.equal(await evaluate("location.href"), url);
    // Session only. Never put the key into a JS expression, file, log or process argument.
    const { result } = await cdp("Runtime.callFunctionOn", {
        objectId: (await cdp("Runtime.evaluate", { expression: "document" })).result.objectId,
        functionDeclaration: `function(value) {
            if(location.href!==${JSON.stringify(url)} || this.querySelector("#remember-credentials").checked ||
                this.querySelector("#provider").value!=="meta") return false;
            const field=this.querySelector("#provider-key");
            field.value=value;
            field.dispatchEvent(new Event("input",{bubbles:true}));
            return true;
        }`, arguments: [{ value: key }], returnByValue: true
    });
    assert.equal(result.value, true);
    await click("#save-settings");
    await until("Meta settings", async () => (await state()).settings.model === model);
    await click("#usage-section summary");
    await until("usage report", () => evaluate("!document.querySelector('#usage-report').hidden"));
    await click("#usage-pricing summary");
    const rates = async (daily, monthly) => {
        await input("#usage-input", "1");
        await input("#usage-output", "3");
        await input("#usage-daily", daily);
        await input("#usage-monthly", monthly);
        await click("#usage-save");
        await until("test rates", async () => (await text("#usage-save-status")).includes("saved"));
    };
    await rates("", "");
    await click("#back");
    await click("#data-tab");
    const clear = () => click(".tp-sheet-actions button:nth-child(2)");
    const preview = () => text(".tp-sheet-grid");
    const ready = async () => {
        await until("model table", () => evaluate("!document.querySelector('#data-tools').inert"), 32000);
        console.log(await text("#data-status"));
        if (await evaluate("document.querySelector('#data-status').dataset.error==='true'")) throw new Error("Data request failed");
    };
    await click(".tp-sheet-actions button");
    await until("local table", () => evaluate("document.querySelectorAll('.tp-sheet-grid tbody tr').length===2"));
    await until("read highlight", () => events.includes("highlight"));
    await clear();
    const highlights = async enabled => {
        await click("#settings-button");
        await click("#action-highlights");
        await until("highlight setting", () => evaluate(`chrome.storage.local.get("tabPilotHighlights")
            .then(v => v.tabPilotHighlights === ${enabled} && !document.querySelector("#action-highlights").disabled)`));
        await click("#back");
    };
    await highlights(false);
    events.length = 0;
    await click("#data-compare summary");
    await click("#data-tabs input:not(:checked)");
    await click("#compare-start");
    await ready();
    const comparison = () => evaluate(`Object.fromEntries(Array.from(document.querySelectorAll(".tp-sheet-comparison tbody tr"),
        row => [row.cells[0].textContent, Array.from(row.querySelectorAll("td"), cell => cell.textContent)]))`);
    const local = await comparison();
    assert.deepEqual(local["Prices found"].sort(), ["€179, €79", "€199, €79"]);
    assert.doesNotMatch(await preview(), /999/);
    assert.equal((await report()).today.calls, 0);
    assert.ok(!events.includes("highlight"));
    await highlights(true);
    await clear();
    console.log("PASS local reads, duplicate removal, parallel comparison and read highlights");
    await click("#data-use-ai");
    await input("#compare-fields", "Desk price, Chair delivery");
    await click("#compare-start");
    await ready();
    await until("AI read highlights", () => events.includes("highlight"));
    const ai = await comparison();
    assert.deepEqual(ai.Title, local.Title);
    for (const [i, title] of ai.Title.entries()) {
        assert.match(ai["Desk price"][i], title === "Maple shop" ? /199/ : /179/);
        assert.match(ai["Chair delivery"][i], /Monday/i);
    }
    await clear();
    await click("#data-extract summary");
    await input("#extract-fields", "Product, Price, Delivery");
    await click("#extract-start");
    await ready();
    assert.match(await preview(), /Desk/);
    assert.match(await preview(), /Chair/);
    console.log("PASS live comparison and AI extraction");
    const navigate = async path => {
        await evaluate(`chrome.tabs.update(${maple},{url:${JSON.stringify(base + path)}}).then(()=>true)`);
        await until("local catalog page", () => evaluate(`chrome.tabs.get(${maple}).then(t=>t.status==='complete' && t.url===${JSON.stringify(base + path)})`));
        await click("#refresh-tabs");
        await delay(350);
    };
    await navigate("/more");
    await click("#extract-append");
    await ready();
    assert.match(await preview(), /Lamp/);
    assert.equal(await evaluate("document.querySelectorAll('.tp-sheet-grid tbody tr').length"), 3);
    for (const [label, ext] of [["Excel", "xlsx"], ["CSV", "csv"], ["JSON", "json"]]) {
        await click('[aria-label="Download ' + label + '"]');
        const bytes = await until(label, () => readFile(join(downloads, "tabpilot." + ext)).catch(() => null));
        if (ext === "xlsx") assert.equal(bytes.subarray(0, 2).toString(), "PK");
        if (ext === "json") assert.equal(JSON.parse(bytes).length, 3);
        for (const item of ["Desk", "Chair", "Lamp"]) assert.ok(bytes.includes(item));
    }
    console.log("PASS AI page merge and real Excel, CSV and JSON downloads");
    await clear();
    await navigate("/maple");
    events.length = 0;
    await click("#workflows-tab");
    await click("#workflow-new");
    await input("#workflow-name", "Local preview");
    await input("#workflow-prompt", "Use only this local test page. Fill the Sample label field with {{label}}. Click Preview label once. Read the resulting reference. Call complete_task with it as evidence, then reply with a Markdown table with Reference and Desk price. Do not navigate or open tabs.");
    await input("#workflow-stages", "1");
    await click("#workflow-research");
    await click("#workflow-save");
    await until("saved workflow", () => evaluate("!!document.querySelector('#workflow-saved button')"));
    await click("#workflow-saved button");
    await input("#workflow-field-0", code);
    await click("#workflow-schedule");
    await click("#schedule-submit");
    async function job(index) {
        const task = await until("completed task", async () => {
            const jobs = (await state()).jobs.sort((a,b) => a.createdAt-b.createdAt);
            const current = jobs[index];
            if (current && !current.executing && ["completed","failed","interrupted","paused"].includes(current.status)) return current;
        }, 110000);
        console.log("Workflow", task.status, (await report()).today.calls, "calls so far");
        if (task.status !== "completed") throw new Error(String(task.summary).slice(0, 170));
        return task;
    }
    const first = await job(0);
    assert.ok(first.evidence.includes(target) && events.includes("verified"));
    assert.ok(events.includes("highlight"));
    await until("task card", () => evaluate("document.querySelector('#tasks-list').innerText.includes('Completed')"));
    await click("#tasks-list .task-actions button");
    await until("exportable workflow table", () => evaluate("!!document.querySelector('#messages .open-sheet')"));
    await click("#messages .open-sheet");
    assert.ok((await preview()).includes(target));
    await clear();
    console.log("PASS saved template, variable, scheduler, real fill/click and agent results export");
    await click("#data-workflow");
    await input("#workflow-field-0", "Product and Price");
    await input("#workflow-field-1", "2");
    await click("#workflow-run");
    await job(1);
    await until("pagination result", () => evaluate("document.querySelector('#tasks-list').innerText.includes('Completed')"));
    await click("#tasks-list .task-actions button");
    await until("pagination table", () => evaluate("!!document.querySelector('#messages .open-sheet')"));
    await click("#messages .open-sheet");
    for (const item of ["Lamp", "Desk", "Chair"]) assert.ok((await preview()).includes(item), "Missing " + item);
    await clear();
    console.log("PASS multi-page workflow");
    const { today, month, recent } = await report();
    console.log("Usage at synthetic rates", today);
    assert.equal(today.completed, 5);
    assert.ok(today.inputTokens > 0 && today.outputTokens > 0 && today.missing === 0);
    assert.ok(Math.abs(today.usd - (today.inputTokens + 3 * today.outputTokens) / 1e6) < 1e-9);
    assert.equal(month.calls, today.calls);
    assert.equal(recent.length, 5);
    assert.ok(recent.every(entry => entry.provider === "meta" && entry.model === model && entry.calls > 0));
    for (const period of ["Daily", "Monthly"]) {
        await click("#settings-button");
        await until("report refresh", () => evaluate("!document.querySelector('#usage-refresh').disabled"));
        await rates(period === "Daily" ? "0.000001" : "", period === "Monthly" ? "0.000001" : "");
        await click("#back");
        await click("#extract-start");
        await until("blocked request", () => evaluate("!document.querySelector('#data-tools').inert"), 32000);
        const reason = await text("#data-status");
        console.log(reason);
        assert.ok(reason.includes(period + " estimated spending limit"));
        assert.equal((await report()).today.calls, today.calls);
    }
    console.log("PASS usage, daily and monthly limits");
}

try {
    await verify();
} catch (error) {
    console.error(String(error.message).replaceAll(key, "[redacted]").slice(0, 250), error.stack?.split("\n").find(line => line.includes("live-ember-features.mjs")));
    process.exitCode = 1;
} finally {
    if (browser) await browser("Browser.close").catch(() => {});
    for (const socket of sockets) socket.terminate();
    if (child?.pid && child.exitCode === null) {
        await Promise.race([once(child, "exit"), delay(2000)]);
        if (child.exitCode === null) child.kill();
    }
    server.close();
    assert.equal(dirname(root), scratch);
    assert.ok(basename(root).startsWith("ember-test-"));
    await rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 200 });
}
