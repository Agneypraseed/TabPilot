import { z } from "zod";
import { PROVIDER_KEYS } from "./agent-models.mjs";

// Safe, fixed messages for command handlers that otherwise redact SDK errors.
export class UsageLimitError extends Error {}

const usd = z.number().nonnegative().max(1_000_000);
const identity = z.object({ provider: z.enum(Object.keys(PROVIDER_KEYS)), model: z.string().trim().min(1).max(150) });
const limits = { dailyUsd: usd.positive().nullable(), monthlyUsd: usd.positive().nullable() };
const rate = identity.extend({ inputUsd: usd, outputUsd: usd });
const settings = identity.extend({ ...limits, inputUsd: usd.nullable(), outputUsd: usd.nullable() }).strict();
const count = z.number().int().nonnegative();
const tokens = z.object({ inputTokens: count, outputTokens: count, calls: count, missing: count });
const counters = tokens.extend({ finished: count, completed: count, durationMs: count });
const task = identity.extend({ ...tokens.shape, id: z.string().uuid(), kind: z.enum(["chat", "research", "scheduled", "comparison", "extraction"]),
    startedAt: count, durationMs: count, status: z.enum(["running", "completed", "failed", "cancelled", "paused", "interrupted"]) });
const snapshot = z.object({ ...limits, day: z.string(), rates: z.array(rate),
    models: z.array(identity.extend({ today: counters, month: counters })), recent: z.array(task) });
const empty = () => ({ inputTokens: 0, outputTokens: 0, calls: 0, missing: 0 });
const totals = () => ({ ...empty(), finished: 0, completed: 0, durationMs: 0 });
const totalFields = Object.keys(totals());
const summary = () => ({ ...totals(), usd: 0, unpriced: false });
const same = (a, b) => a.provider === b.provider && a.model === b.model;
const recentLimit = 100;

function rollCalendar(state, now) {
    const date = new Date(now);
    const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, "0")).join("-");
    if (day === state.day) return;
    if (state.day.slice(0, 7) !== day.slice(0, 7)) state.models = [];
    else for (const model of state.models) model.today = totals();
    state.day = day;
}

function estimate(stats, price) {
    const unpriced = !price && stats.calls > 0;
    const cost = price ? (stats.inputTokens * price.inputUsd + stats.outputTokens * price.outputUsd) / 1e6 : 0;
    return { ...stats, usd: cost, unpriced };
}

function summarize(state) {
    const today = summary(), month = summary(), providers = new Map();
    const models = state.models.map(({ provider, model, today: daily, month: monthly }) => {
        const price = state.rates.find(item => same(item, { provider, model }));
        const stats = { provider, model, today: estimate(daily, price), month: estimate(monthly, price) };
        if (!providers.has(provider)) providers.set(provider, { provider, month: summary() });
        for (const [sum, part] of [[today, stats.today], [month, stats.month], [providers.get(provider).month, stats.month]]) {
            for (const key of totalFields) sum[key] += part[key];
            sum.usd += part.usd;
            sum.unpriced ||= part.unpriced;
        }
        return stats;
    });
    return { today, month, models, providers: [...providers.values()] };
}

function reasonToBlock(state, current, report) {
    if (!state.dailyUsd && !state.monthlyUsd) return "";
    report ??= summarize(state);
    for (const [period, max, label] of [["today", state.dailyUsd, "Daily"], ["month", state.monthlyUsd, "Monthly"]]) {
        if (!max) continue;
        const stats = report[period];
        if (stats.usd >= max - Number.EPSILON * max) return label + " estimated spending limit reached. Review Settings → Usage and costs.";
        if (stats.unpriced) return "Add rates for unpriced models in Settings → Usage and costs before continuing with a spending limit.";
        if (stats.missing) return "Token counts are missing for this period. Review spending limits in Settings → Usage and costs.";
    }
    if (current && !state.rates.some(price => same(price, current))) return "Set rates for this model in Settings → Usage and costs before using it with a spending limit.";
    return "";
}

function asReport(state, unsaved = false) {
    const stats = summarize(state);
    return { ...stats, rates: state.rates.map(price => ({ ...price })), dailyUsd: state.dailyUsd,
        monthlyUsd: state.monthlyUsd, day: state.day, unsaved, blocked: reasonToBlock(state, undefined, stats),
        recent: state.recent.map(row => estimate(row, state.rates.find(price => same(price, row)))) };
}

const validTokens = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
function addResponse(stats, usage) {
    const input = validTokens(usage?.inputTokens), output = validTokens(usage?.outputTokens);
    stats.calls++;
    stats.inputTokens += input;
    stats.outputTokens += output;
    if (!input && !output) stats.missing++;
}

// Keep compact calendar counters and bounded task details, never model inputs,
// generated text, browser observations, credential values or SDK state.
export class UsageLedger {
    constructor({ storage, now = Date.now } = {}) {
        this.storage = storage;
        this.now = now;
        this.profiles = new Map();
        this.unsaved = new Set();
        this.tail = Promise.resolve();
    }
    access(owner, operation) {
        const key = "usage.v1." + z.string().uuid().parse(owner);
        const result = this.tail.then(async () => {
            let state = this.profiles.get(key);
            if (!state) {
                try {
                    const saved = (await this.storage?.get(key))?.[key];
                    state = saved === undefined ? { day: "", models: [], rates: [], recent: [], dailyUsd: null, monthlyUsd: null } : snapshot.parse(saved);
                    for (const row of state.recent) if (row.status === "running") row.status = "interrupted";
                } catch { throw new UsageLimitError("Cannot read usage or verify spending limits. Check storage and reopen TabPilot."); }
                this.profiles.set(key, state);
            }
            rollCalendar(state, this.now());
            return operation(state, key);
        });
        this.tail = result.catch(() => {});
        return result;
    }
    async persist(state, key) {
        try { await this.storage?.set({ [key]: state }); this.unsaved.delete(key); }
        catch { throw new UsageLimitError("Could not save usage or spending limits. Check available storage and try again."); }
    }
    report(owner) {
        return this.access(owner, (state, key) => asReport(state, this.unsaved.has(key)));
    }
    configure(owner, input) {
        const parsed = settings.safeParse(input);
        if (!parsed.success) throw new Error("Enter valid USD rates and positive spending limits, or leave limits blank.");
        const { dailyUsd, monthlyUsd, ...price } = parsed.data;
        if ((price.inputUsd === null) !== (price.outputUsd === null)) throw new Error("Enter both input and output rates or leave both blank.");
        return this.access(owner, async (state, key) => {
            const rates = state.rates.filter(row => !same(row, price));
            if (price.inputUsd !== null) rates.push(price);
            const next = { ...state, dailyUsd, monthlyUsd, rates };
            await this.persist(next, key);
            this.profiles.set(key, next);
            return asReport(next);
        });
    }
    begin(owner, { id, kind, provider, model }) {
        const row = task.parse({ id, kind, provider, model, startedAt: this.now(), durationMs: 0, status: "running", ...empty() });
        let attempted = false;
        const record = (usage, finished) => this.access(owner, async (state, key) => {
            let entry = state.models.find(item => same(item, row));
            if (!entry) {
                entry = { provider, model, today: totals(), month: totals() };
                state.models.push(entry);
            }
            if (finished || row.status === "running") row.durationMs = Math.max(0, this.now() - row.startedAt);
            if (!finished) addResponse(row, usage);
            for (const stats of [entry.today, entry.month]) {
                if (!finished) addResponse(stats, usage);
                else if (["completed", "failed", "cancelled"].includes(row.status)) {
                    stats.finished++;
                    if (row.status === "completed") {
                        stats.completed++;
                        stats.durationMs += row.durationMs;
                    }
                }
            }
            state.recent = [{ ...row }, ...state.recent.filter(item => item.id !== id)].slice(0, recentLimit);
            // A completed provider call must never be repeated due to a failed
            // storage write. Retain the counters and retry before another call.
            try { await this.persist(state, key); } catch { this.unsaved.add(key); }
        });
        return {
            wrap: target => {
                if (typeof target?.getResponse !== "function") return target;
                return {
                    supportsPromptModelSelection: target.supportsPromptModelSelection,
                    getRetryAdvice: target.getRetryAdvice?.bind(target),
                    getResponse: async request => {
                        await this.access(owner, async (state, key) => {
                            if (this.unsaved.has(key)) await this.persist(state, key);
                            const reason = reasonToBlock(state, row);
                            if (reason) throw new UsageLimitError(reason);
                        });
                        request?.signal?.throwIfAborted();
                        if (row.status !== "running") throw new Error("This usage session is closed.");
                        attempted = true;
                        const response = await target.getResponse(request);
                        await record(response.usage, false);
                        return response;
                    },
                    async *getStreamedResponse() { throw new Error("Usage tracking requires non-streaming model calls."); }
                };
            },
            finish: async status => {
                if (row.status !== "running") return;
                row.status = ["completed", "cancelled", "paused", "interrupted"].includes(status) ? status : "failed";
                if (attempted) await record(undefined, true);
            }
        };
    }
}
