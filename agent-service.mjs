const randomUUID = () => globalThis.crypto.randomUUID();
import { z } from "zod";
import { runBrowserAgent } from "./agent-runner.mjs";
import { createConfiguredModel, DEFAULT_OPENAI_MODEL, formatAgentError, PROVIDER_KEYS as providers } from "./agent-models.mjs";
import { checkModel } from "./model-check.mjs";
import { historyDeleteQuery, historyQuery } from "./history-schema.mjs";
import { HumanRequests, ActiveRunBudget } from "./human-requests.mjs";
const isAbsolute = value => /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(value);
const defaultDownloadDirectory = () => {
    if (!globalThis.process?.versions?.node) return "/Downloads";
    const url = new URL("./.tabpilot/downloads/", import.meta.url);
    return url.protocol === "file:" ? decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, "$1") : "/Downloads";
};

const settingsSchema = z.object({
    provider: z.enum(Object.keys(providers)), model: z.string().trim().min(1).max(150),
    maxTurns: z.number().int().min(1).max(100), timeoutMs: z.number().int().min(1000).max(900000),
    maxTaskTurns: z.number().int().min(1).max(500).default(120), maxTaskActiveMs: z.number().int().min(1000).max(3600000).default(900000),
    historyRetentionDays: z.number().int().min(0).max(365).default(0),
    approvalMode: z.enum(["important", "every-action"]).default("important"), soundAlerts: z.boolean().default(true),
    downloadDirectory: z.string().trim().min(1).max(1000).refine(value => isAbsolute(value) && !/[\u0000-\u001f\u007f-\u009f]/.test(value), "Choose an absolute local download folder.").default(defaultDownloadDirectory())
}).strict();
const startSchema = z.object({ prompt: z.string().trim().min(1).max(12000),
    tabId: z.number().int().nonnegative(), mode: z.enum(["browser", "computer"]), scope: z.string().uuid().optional(), tabTitle: z.string().max(500).optional() }).strict();

export class AgentService {
    constructor({ env = globalThis.process?.env ?? {}, settings, saveSettings = async () => {}, run = runBrowserAgent, configure = createConfiguredModel, traceStore,
        sessionId, manageTraceStore = true, runnerOptions = {}, onCheckpoint = async () => {}, allowUnconfiguredSettings = false, executionMode = "bridge", taskBudget, usageMeter } = {}) {
        this.env = { ...env };
        this.executionMode = executionMode;
        this.allowUnconfiguredSettings = allowUnconfiguredSettings;
        this.settings = settingsSchema.parse(settings ?? {
            provider: env.AGENT_PROVIDER || "openai", model: env.AGENT_MODEL || DEFAULT_OPENAI_MODEL,
            maxTurns: Number(env.AGENT_MAX_TURNS || 30), timeoutMs: Number(env.AGENT_TIMEOUT_MS || 300000)
        });
        this.saveSettings = saveSettings;
        this.runAgent = run;
        this.configureModel = configure;
        this.listeners = new Set();
        this.sessionId = sessionId ?? randomUUID();
        this.runnerOptions = runnerOptions;
        this.taskBudget = taskBudget;
        this.usageMeter = usageMeter;
        this.onCheckpoint = onCheckpoint;
        this.traceStore = traceStore;
        this.historyListeners = new Set();
        if (traceStore && manageTraceStore) { traceStore.bridgeSessionId = this.sessionId; traceStore.onChange = () => {
            for (const listener of this.historyListeners) listener(traceStore.revision);
        }; }
        this.revision = 0;
        this.history = [];
        this.humanRequests = new HumanRequests({ onChange: () => this.emit() });
        this.conversationTab = null;
        this.state = { status: "idle", runId: null, events: [], screenshot: null };
    }
    get active() { return ["running", "pausing", "paused", "needs-input", "waiting-for-worker", "stopping"].includes(this.state.status); }
    async waitForWorker(operation) {
        this.budget?.suspend();
        this.state.status = "waiting-for-worker";
        this.emit();
        try { return await operation(); }
        finally {
            if (!this.controller.signal.aborted) { this.state.status = "running"; this.emit(); }
            this.budget?.resume();
        }
    }
    snapshot() {
        return { ...this.state, requests: this.humanRequests.list(), historyRevision: this.traceStore?.revision ?? 0, historyAvailable: !!this.traceStore, historyCanDelete: typeof this.traceStore?.remove === "function", historyWarning: this.historyWarning, sessionId: this.sessionId, revision: this.revision, settings: { ...this.settings }, providers: Object.entries(providers).map(([id, key]) => ({ id, configured: Boolean(this.env[key]?.trim()) })) };
    }
    subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
    subscribeHistory(listener) { this.historyListeners.add(listener); return () => this.historyListeners.delete(listener); }
    emit() { this.revision++; const state = this.snapshot(); for (const listener of this.listeners) listener(state); }
    event(kind, text, extra = {}) {
        const event = { id: randomUUID(), kind, text, time: Date.now(), ...extra };
        this.state.events.push(event);
        if (this.traceContext && kind !== "tool") this.traceStore.append(this.traceContext, event).catch(error => this.traceFailure(error));
        this.state.events = this.state.events.slice(-160);
        this.emit();
    }
    traceFailure(error) {
        this.historyWarning = `History could not be saved: ${formatAgentError(error, this.env)}`;
        this.emit();
    }
    async requestHuman(request) {
        this.controller.signal.throwIfAborted();
        if (["pausing", "paused"].includes(this.state.status)) this.pauseAfterInput = true;
        this.budget?.suspend();
        this.state.status = "needs-input";
        this.event("attention", request.question, { requestKind: request.kind, detail: request.detail });
        try {
            const response = await this.humanRequests.request(request, {
                signal: this.controller.signal, runId: this.state.runId, tabId: this.state.tabId, scope: this.traceContext?.scope ?? this.runScope
            });
            if (response.decision === "deny" && !this.declinedRequest) this.decline(request);
            this.controller.signal.throwIfAborted();
            this.state.status = this.pauseAfterInput ? "pausing" : "running";
            this.event("user", response.decision === "answer" ? response.text : `User response: ${response.decision}`, { responseKind: request.kind });
            return response;
        } finally { this.budget?.resume(); }
    }
    decline(request) {
        this.declinedRequest = { kind: request.kind, question: request.question };
        this.state.status = "stopping";
        const reason = new Error("Paused because you declined the request. Review the task and give new direction before resuming.");
        this.controller.abort(reason);
        this.event("user", "User declined the request. The task is paused for review.", { responseKind: request.kind });
    }
    async checkpoint() {
        this.controller.signal.throwIfAborted();
        if (this.state.status === "pausing") { this.state.status = "paused"; this.emit(); }
        if (this.state.status === "paused") {
            this.budget?.suspend();
            await new Promise((resolve, reject) => {
                const abort = () => { this.wake = null; reject(this.controller.signal.reason); };
                this.wake = () => { this.controller.signal.removeEventListener("abort", abort); this.wake = null; resolve(); };
                this.controller.signal.addEventListener("abort", abort, { once: true });
            });
            this.budget?.resume();
        }
        this.controller.signal.throwIfAborted();
    }
    async command(method, payload = {}) {
        if (method === "state") return this.snapshot();
        if (method === "model-test") {
            if (this.testingModel) throw new Error("A model test is already running. Wait for it to finish.");
            this.testingModel = true;
            try { return { check: await checkModel(payload, this) }; }
            finally { this.testingModel = false; }
        }
        if (method === "human-response") {
            const request = this.humanRequests.list().find(item => item.id === payload.id);
            const response = this.humanRequests.respond(payload);
            // Abort in this turn, before the resolved tool promise or any new
            // SDK/model/browser work can run. Invalid/stale replies throw above.
            if (response.decision === "deny") this.decline(request);
            return this.snapshot();
        }
        if (["history-list", "history-events", "history-image"].includes(method)) {
            const query = historyQuery.parse(payload);
            if (!this.traceStore) throw new Error("Restart the bridge to enable History.");
            const operation = { "history-list": "list", "history-events": "events", "history-image": "artifact" }[method];
            return { history: await this.traceStore[operation](query) };
        }
        if (method === "history-delete") {
            const query = historyDeleteQuery.parse(payload);
            if (!this.traceStore?.remove) throw new Error("History deletion is unavailable in this runtime.");
            return { history: await this.traceStore.remove(query) };
        }
        if (method === "settings") {
            if (this.active) throw new Error("Stop the current run before changing model settings.");
            const next = settingsSchema.parse(payload);
            if (!this.allowUnconfiguredSettings && !this.env[providers[next.provider]]?.trim()) throw new Error(`Configure ${providers[next.provider]} in Settings before selecting this provider.`);
            await this.saveSettings(next);
            this.settings = next;
            this.history = [];
            this.emit();
            return this.snapshot();
        }
        if (method === "clear") {
            if (this.active) throw new Error("Stop the current run before starting a new chat.");
            this.history = [];
            this.conversationTab = null;
            this.state = { status: "idle", runId: null, events: [], screenshot: null };
            this.traceContext = null;
            this.emit();
            return this.snapshot();
        }
        if (method === "start") {
            if (this.active) throw new Error("An agent task is already running.");
            const input = startSchema.parse(payload);
            if (this.conversationTab !== input.tabId) { this.history = []; this.state.events = []; }
            this.conversationTab = input.tabId;
            this.controller = new AbortController();
            this.runScope = input.scope;
            this.pauseAfterInput = false;
            this.declinedRequest = null;
            this.steering = [];
            this.state = { ...this.state, status: "running", runId: randomUUID(), tabId: input.tabId, mode: input.mode, screenshot: null };
            this.traceContext = this.traceStore && input.scope ? { scope: input.scope, tabId: input.tabId, runId: this.state.runId } : null;
            this.traceReady = this.traceContext ? this.traceStore.start({ ...this.traceContext,
                bridgeSessionId: this.sessionId, source: "workspace", task: input.prompt, title: input.tabTitle,
                provider: this.settings.provider, model: this.settings.model, mode: input.mode }).catch(error => this.traceFailure(error)) : Promise.resolve();
            this.event("user", input.prompt);
            // Own the promise: returning immediately lets the panel receive progress
            // and send stop/steering while the model is working.
            this.running = this.execute(input);
            return this.snapshot();
        }
        if (!this.active) throw new Error("No agent task is running.");
        if (payload.runId !== this.state.runId) throw new Error("This control belongs to a previous run. Refresh the panel.");
        if (method === "steer") {
            const text = z.string().trim().min(1).max(12000).parse(payload.text);
            if (this.steering.length >= 10) throw new Error("Wait for the agent to read your queued guidance.");
            this.steering.push(text);
            this.event("user", text, { queued: true });
        } else if (method === "pause") {
            if (this.state.status === "needs-input") this.pauseAfterInput = true;
            if (this.state.status === "running") this.state.status = "pausing";
            this.event("status", "Pause requested");
        } else if (method === "resume") {
            this.pauseAfterInput = false;
            if (["paused", "pausing"].includes(this.state.status)) { this.state.status = "running"; this.wake?.(); this.event("status", "Run resumed"); }
        } else if (method === "stop") {
            this.state.status = "stopping";
            this.controller.abort(new Error("Stopped by user."));
            this.event("status", "Stop requested");
        } else throw new Error("Unknown agent command.");
        return this.snapshot();
    }
    async execute(input) {
        let configured;
        const traceContext = this.traceContext;
        const controller = this.controller;
        const { taskBudget } = this;
        const budget = this.budget = new ActiveRunBudget(this.settings.timeoutMs, () => controller.abort(new Error("Run active-time limit reached.")),
            active => taskBudget?.track(controller, active));
        const abortTask = () => controller.abort(taskBudget.signal.reason);
        taskBudget?.signal.addEventListener("abort", abortTask, { once: true });
        if (taskBudget?.signal.aborted) abortTask();
        this.lastResult = undefined;
        try {
            await this.traceReady;
            controller.signal.throwIfAborted();
            configured = await this.configureModel({ ...this.env, AGENT_PROVIDER: this.settings.provider, AGENT_MODEL: this.settings.model });
            this.controller.signal.throwIfAborted();
            const options = typeof this.runnerOptions === "function" ? this.runnerOptions(this) : this.runnerOptions;
            const result = await this.runAgent(input.prompt, {
                ...options,
                model: this.usageMeter?.wrap(configured.model) ?? configured.model, modelSettings: configured.modelSettings, targetTabId: input.tabId, mode: input.mode,
                maxTurns: taskBudget ? Math.min(this.settings.maxTurns, taskBudget.turns) : this.settings.maxTurns,
                consumeModelTurn: () => taskBudget?.consumeTurn(), signal: this.controller.signal, history: this.history,
                traceContext,
                requestHuman: request => this.requestHuman(request), approvalMode: this.settings.approvalMode,
                downloadDirectory: this.settings.downloadDirectory,
                checkpoint: () => this.checkpoint(), hasSteering: () => this.steering.length > 0,
                getSteering: () => {
                    const messages = this.steering.splice(0);
                    if (messages.length) this.event("status", "New guidance received");
                    return messages;
                },
                onActivity: activity => this.event("tool", activity.tool, {...activity,...(activity.error ? {error:formatAgentError({message:activity.error},this.env)} : {})}),
                onLocalTool: activity => {
                    this.event("tool", activity.tool, activity);
                    // Browser tools are archived at the HTTP boundary. SDK-local
                    // coordination/help tools never cross it, so archive them here.
                    if (traceContext) this.traceStore.append(traceContext, { kind: "tool", ...activity }).catch(error => this.traceFailure(error));
                },
                onObservation: image => { this.state.screenshot = image; this.emit(); }
            });
            this.controller.signal.throwIfAborted();
            this.history = result.history ?? [];
            await this.onCheckpoint(result);
            this.lastResult = result;
            this.state.status = "completed";
            this.event("assistant", result.answer);
            if (this.steering.length) this.event("status", "The run finished before reading your last guidance. Send it as a new task.");
        } catch (error) {
            this.state.status = this.controller.signal.aborted ? "stopped" : "error";
            // A cancelled operation may have reached Chrome. Do not replay its old
            // tool calls; a follow-up starts from a fresh page observation.
            this.history = [];
            this.event(this.state.status === "error" ? "error" : "status", formatAgentError(this.controller.signal.reason ?? error, this.env));
        } finally {
            const finalStatus = this.state.status;
            budget.stop();
            taskBudget?.signal.removeEventListener("abort", abortTask);
            try { await configured?.close(); } catch { /* Runtime outcome already reported. */ }
            if (traceContext) await this.traceStore.finish(traceContext, finalStatus).catch(error => this.traceFailure(error));
            this.emit();
        }
    }
    disconnect() {
        if (this.active) { this.state.status = "stopping"; this.controller.abort(new Error("Extension disconnected. Reconnect before starting another task.")); this.emit(); }
    }
}
