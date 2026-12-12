import { createServer } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { parseBrowserCommand } from "./commands.mjs";
import { TraceHistory } from "./trace-history.mjs";
import { TaskManager } from "./task-manager.mjs";
import { runBrowserAgent } from "./agent.mjs";
import { TaskStore } from "./task-store.mjs";
import { FileUsageStorage } from "./usage-storage.mjs";
import { requestBridge } from "./bridge-client.mjs";
import { taskCommandSchema } from "./task-commands.mjs";
import { LocalDownloads } from "./local-downloads.mjs";
import { Notifications, notificationCommandSchema } from "./notifications.mjs";

const historyId = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export function requireObservedDownload(snapshot, url) {
    const target = new URL(url).href;
    if (snapshot.url !== target && !snapshot.elements?.some(element => element.href === target))
        throw new Error("Use a public file link observed on the enabled page. Read the page again to find its URL.");
}

async function readJson(request) {
    const text = await new Promise((resolve, reject) => {
        let chunks = [], bytes = 0, rejected = false;
        request.on("data", chunk => {
            bytes += chunk.length;
            if (bytes > 65536) { rejected = true; chunks = []; reject(new Error("Request exceeds 64 KB.")); }
            else if (!rejected) chunks.push(chunk);
        });
        request.on("end", () => { if (!rejected) resolve(Buffer.concat(chunks).toString("utf8")); });
        request.on("error", reject);
    });
    return JSON.parse(text);
}

export function createBridge({ token, timeoutMs = 20000, agentService, localDownloads, notifications,
    validateLocalDownload = async () => {}, validateBrowserApproval = async () => null } = {}) {
    if (!token) throw new Error("A pairing token is required.");
    let extension = null;
    let extensionScope = randomUUID();
    const traceStore = agentService?.traceStore;
    const pending = new Map();
    const sockets = new Set();
    const historyFailure = error => agentService?.traceFailure(error);
    const finishTrace = async (entry, ok, data) => {
        if (!entry.trace) return;
        await traceStore.append(entry.trace, { kind: "tool", phase: ok ? "complete" : "error", callId: entry.callId,
            tool: entry.command.method, result: data });
        if (entry.external) await traceStore.finish(entry.trace, ok ? "completed" : "error");
    };
    const unsubscribe = agentService?.subscribe(state => {
        if (extension?.readyState === WebSocket.OPEN) extension.send(JSON.stringify({ type: "agent-state", state }));
    });
    const unsubscribeHistory = agentService?.subscribeHistory(revision => {
        if (extension?.readyState === WebSocket.OPEN) extension.send(JSON.stringify({ type: "history-changed", revision }));
    });
    const authenticate = (candidate) => {
        const actual = Buffer.from(candidate ?? "");
        const expected = Buffer.from(token);
        return actual.length === expected.length && timingSafeEqual(actual, expected);
    };
    const reply = (response, status, body) => {
        response.writeHead(status, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store"
        });
        response.end(JSON.stringify(body));
    };
    const server = createServer(async (request, response) => {
        // Browser pages must not be able to use this local API.
        const expectedHost = `127.0.0.1:${server.address().port}`;
        if (request.headers.host !== expectedHost || request.headers.origin !== undefined) {
            return reply(response, 403, { ok: false, error: "Browser-origin requests are not allowed." });
        }
        if (!authenticate(request.headers.authorization?.replace(/^Bearer /, ""))) {
            return reply(response, 401, { ok: false, error: "Invalid local API token." });
        }
        if (request.method !== "POST") {
            return reply(response, 405, { ok: false, error: "Use POST." });
        }
        if (request.url === "/notifications") {
            if (!notifications) return reply(response, 503, { ok: false, error: "Restart the bridge to enable notifications." });
            let command;
            try { command = notificationCommandSchema.parse(await readJson(request)); }
            catch { return reply(response, 400, { ok: false, error: "Invalid notification command (maximum 64 KB)." }); }
            try {
                const data = command.method === "status" ? notifications.status() : await notifications.send(command.payload);
                return reply(response, 200, { ok: true, data });
            } catch { return reply(response, 409, { ok: false, error: "Notification command failed. Check local notification settings." }); }
        }
        if (request.url === "/tasks") {
            if (extension?.readyState !== WebSocket.OPEN) return reply(response, 503, { ok: false, error: "Connect TabPilot before managing tasks." });
            if (!agentService?.connected) return reply(response, 503, { ok: false, error: "Restart the bridge to enable scheduled tasks." });
            let task;
            try { task = taskCommandSchema.parse(await readJson(request)); }
            catch { return reply(response, 400, { ok: false, error: "Invalid task command (maximum 64 KB)." }); }
            try {
                const state = await agentService.command(task.method, { ...task.payload, scope: extensionScope });
                const data = task.method === "task-list" ? state : { tasks: state.jobs };
                return reply(response, 200, { ok: true, data });
            } catch (error) { return reply(response, 409, { ok: false, error: error.message }); }
        }
        let command;
        if (request.url === "/command") {
            try { command = parseBrowserCommand(await readJson(request)); }
            catch { return reply(response, 400, { ok: false, error: "Invalid browser command or arguments (maximum 64 KB)." }); }
        }
        if (request.url === "/tabs") command = { method: "tabs" };
        const match = /^\/snapshot\/(\d+)$/.exec(request.url);
        if (match && Number.isSafeInteger(Number(match[1]))) {
            command = { method: "snapshot", tabId: Number(match[1]) };
        }
        if (!command) return reply(response, 404, { ok: false, error: "Unknown command." });
        if (extension?.readyState !== WebSocket.OPEN) {
            return reply(response, 503, { ok: false, error: "Open TabPilot and connect the local bridge." });
        }
        if (pending.size >= 16) return reply(response, 429, { ok: false, error: "Too many pending requests." });
        const targetExtension = extension;

        const id = randomUUID();
        let trace = null, external = false;
        if (traceStore && command.method !== "approval-context" && Number.isSafeInteger(command.tabId)) {
            try {
                const workspace = agentService.traceContextFor?.(request.headers["x-tabpilot-run"], command.tabId, extensionScope) ?? agentService.traceContext;
                if (agentService.active && workspace && request.headers["x-tabpilot-run"] === workspace.runId &&
                    command.tabId === workspace.tabId && extensionScope === workspace.scope) trace = workspace;
                else {
                    external = true;
                    trace = { scope: extensionScope, tabId: command.tabId, runId: id };
                    const source = ["cli", "mcp"].includes(request.headers["x-tabpilot-source"]) ? request.headers["x-tabpilot-source"] : "api";
                    await traceStore.start({ ...trace, source, task: `${source.toUpperCase()} · ${command.method}`, bridgeSessionId: agentService.sessionId });
                }
                const args = { ...command.params };
                if (command.method === "fill" && "text" in args) args.text = "[typed value omitted; inspect resulting page state]";
                await traceStore.append(trace, { kind: "tool", phase: "running", callId: id, tool: command.method, arguments: args });
            } catch (error) { trace = null; historyFailure(error); }
        }
        const entry = { response, command, trace, external, callId: id };
        if (extension !== targetExtension || extension?.readyState !== WebSocket.OPEN || response.destroyed || pending.size >= 16) {
            void finishTrace(entry, false, { error: "Browser connection changed or request cancelled before dispatch." }).catch(historyFailure);
            if (!response.destroyed) reply(response, 503, { ok: false, error: "Browser connection changed. Reconnect and try again." });
            return;
        }
        if (["download-local", "download-local-status", "download-local-cancel"].includes(command.method)) {
            try {
                if (!localDownloads) throw new Error("Restart the bridge to enable local downloads.");
                const context = { scope: extensionScope, tabId: command.tabId, ...command.params };
                if (command.method === "download-local") await validateLocalDownload(context);
                if (command.approval) {
                    const data = await validateBrowserApproval(command);
                    if (data?.verified !== true) throw new Error("The local transfer approval could not be rechecked. Observe the page and request fresh approval.");
                }
                const operation = { "download-local": "start", "download-local-status": "status", "download-local-cancel": "cancel" }[command.method];
                const data = await localDownloads[operation](context);
                await finishTrace(entry, true, data).catch(historyFailure);
                if (!response.destroyed) reply(response, 200, { ok: true, data });
            } catch (error) {
                await finishTrace(entry, false, { error: error.message }).catch(historyFailure);
                if (!response.destroyed) reply(response, 409, { ok: false, error: error.message });
            }
            return;
        }
        const timer = setTimeout(() => {
            pending.delete(id);
            void finishTrace(entry, false, { error: "Extension request timed out; action outcome unknown." }).catch(historyFailure);
            reply(response, 504, { ok: false, error: "Extension request timed out." });
        }, timeoutMs);
        entry.timer = timer;
        pending.set(id, entry);
        response.on("close", () => {
            clearTimeout(timer);
            if (pending.delete(id)) void finishTrace(entry, false, { error: "Client disconnected; action outcome unknown." }).catch(historyFailure);
        });
        extension.send(JSON.stringify({ type: "request", id, ...command }));
    });
    const webSockets = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
    server.on("upgrade", (request, socket, head) => {
        if (request.url !== "/extension" ||
            request.headers.host !== `127.0.0.1:${server.address().port}` ||
            !/^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.origin ?? "")) {
            socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
            return;
        }
        webSockets.handleUpgrade(request, socket, head, (client) => {
            sockets.add(client);
            let authenticated = false;
            const authTimer = setTimeout(() => client.close(1008, "Pairing timed out"), 3000);
            client.on("error", () => {});
            client.on("message", (data) => {
                let message;
                try { message = JSON.parse(data.toString()); }
                catch { client.close(1008, "Invalid JSON"); return; }
                if (!authenticated) {
                    if (message?.type !== "authenticate" || typeof message.token !== "string" ||
                        !authenticate(message.token) || extension) {
                        client.close(1008, "Pairing failed or another extension is connected");
                        return;
                    }
                    clearTimeout(authTimer);
                    authenticated = true;
                    extension = client;
                    extensionScope = historyId(message.historyScope) ? message.historyScope : extensionScope;
                    void agentService?.connected?.({ scope: extensionScope, profileId: historyId(message.profileId) ? message.profileId : undefined })?.catch(error => agentService.traceFailure(error));
                    client.send(JSON.stringify({ type: "ready" }));
                    if (agentService) client.send(JSON.stringify({ type: "agent-state", state: agentService.snapshot() }));
                    return;
                }
                if (message?.type === "agent-request" && typeof message.id === "string" && message.id.length <= 100 && typeof message.method === "string") {
                    if (!agentService) {
                        client.send(JSON.stringify({ type: "agent-response", id: message.id, ok: false, error: "Restart the bridge to enable the agent interface." }));
                        return;
                    }
                    const payload = (["start", "task-create", "task-resume", "task-cancel", "task-retry-repeat", "select-tab", "human-response"].includes(message.method) || message.method.startsWith("history-"))
                        ? { ...message.payload, scope: extensionScope } : message.payload;
                    Promise.resolve().then(() => agentService.command(message.method, payload)).then(
                        result => { if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "agent-response", id: message.id, ok: true,
                            ...(message.method === "model-test" ? { check: result.check } :
                                message.method === "analyze-pages" ? { analysis: result.analysis } :
                                message.method.startsWith("usage-") ? { usage: result.usage } :
                                message.method.startsWith("history-") ? { history: result.history } : { state: result }) })); },
                        error => { if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "agent-response", id: message.id, ok: false, error: error instanceof Error && error.name === "ZodError" ? "Invalid agent settings or task." : String(error.message ?? "Agent command failed.") })); }
                    );
                    return;
                }
                if (message?.type !== "response" || typeof message.id !== "string") return;
                const entry = pending.get(message.id);
                if (!entry) return;
                pending.delete(message.id);
                clearTimeout(entry.timer);
                void finishTrace(entry, message.ok === true, message.ok === true ? message.data : { error: String(message.error ?? "Extension request failed.") }).catch(historyFailure);
                reply(entry.response, message.ok === true ? 200 : 409,
                    message.ok === true
                        ? { ok: true, data: message.data }
                        : { ok: false, error: String(message.error ?? "Extension request failed.") });
            });
            client.on("close", () => {
                clearTimeout(authTimer);
                sockets.delete(client);
                if (extension !== client) return;
                extension = null;
                agentService?.disconnect();
                for (const entry of pending.values()) {
                    const { response, timer } = entry;
                    clearTimeout(timer);
                    void finishTrace(entry, false, { error: "Extension disconnected; action outcome unknown." }).catch(historyFailure);
                    reply(response, 503, { ok: false, error: "Extension disconnected." });
                }
                pending.clear();
            });
        });
    });
    // Application messages keep a connected Chrome 116+ worker responsive.
    const heartbeat = setInterval(() => {
        if (extension?.readyState === WebSocket.OPEN) {
            extension.send(JSON.stringify({ type: "ping" }));
        }
    }, 20000);
    heartbeat.unref();

    return {
        server,
        async close() {
            unsubscribe?.();
            unsubscribeHistory?.();
            agentService?.disconnect();
            await agentService?.close?.();
            await localDownloads?.close?.();
            clearInterval(heartbeat);
            for (const client of sockets) client.terminate();
            await new Promise((done) => server.close(done));
            webSockets.close();
        }
    };
}

async function main() {
    const envFile = new URL(".env.local", import.meta.url);
    if (existsSync(envFile)) loadEnvFile(fileURLToPath(envFile));
    const settingsFile = new URL(".tabpilot/agent-settings.json", import.meta.url);
    let settings;
    try { settings = JSON.parse(await readFile(settingsFile, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw new Error("Invalid local agent settings. Check .tabpilot/agent-settings.json."); }
    const token = randomBytes(32).toString("hex");
    const traceStore = new TraceHistory(fileURLToPath(new URL(".tabpilot/history/", import.meta.url)), { env: process.env, secrets: [token] });
    const notifications = new Notifications({ sanitize: value => traceStore.clean(value) });
    const agentService = new TaskManager({ store: new TaskStore(fileURLToPath(new URL(".tabpilot/tasks.json", import.meta.url)), { sanitize: record => traceStore.clean(record) }),
        usageStorage: new FileUsageStorage(fileURLToPath(new URL(".tabpilot/usage/", import.meta.url))),
        browser: requestBridge, notifications, serviceOptions: { run: runBrowserAgent, settings, traceStore, saveSettings: async next => {
        await writeFile(settingsFile, JSON.stringify(next, null, 2), { mode: 0o600 });
    } } });
    const localDownloads = new LocalDownloads({
        directory: () => agentService.preferences.settings.downloadDirectory,
        metadataFile: fileURLToPath(new URL(".tabpilot/local-downloads.json", import.meta.url)),
        timeoutMs: 120000,
        permitted: async ({ scope, tabId }) => {
            if (agentService.connection?.scope !== scope) throw new Error("Reconnect the originating browser before accessing this download.");
            const tabs = await requestBridge("tabs");
            if (!tabs.some(tab => tab.id === tabId)) throw new Error("Access disabled for this tab.");
            return true;
        }
    });
    await Promise.all([agentService.ready, localDownloads.ready]);
    const bridge = createBridge({ token, agentService, localDownloads, notifications,
        validateBrowserApproval: ({ method, tabId, params, approval }) =>
            requestBridge("approval-context", tabId, { action: { method, params }, approval }),
        validateLocalDownload: async ({ tabId, url }) => {
        const snapshot = await requestBridge("snapshot", tabId);
        requireObservedDownload(snapshot, url);
    } });
    await new Promise((done, reject) => {
        bridge.server.once("error", reject);
        bridge.server.listen(4311, "127.0.0.1", done);
    });
    await mkdir(new URL(".tabpilot/", import.meta.url), { recursive: true });
    await writeFile(new URL(".tabpilot/bridge.json", import.meta.url),
        JSON.stringify({ url: "http://127.0.0.1:4311", token }), { mode: 0o600 });
    console.log("TabPilot bridge listening on http://127.0.0.1:4311");
    console.log("Run npm run cli -- pair to get the token, then connect in TabPilot Settings.");
    for (const signal of ["SIGINT", "SIGTERM"]) {
        process.once(signal, () => { void bridge.close(); });
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
