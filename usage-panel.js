// The extension and developer server own independent usage ledgers. The panel
// fetches a report on demand and resolves task names from the current view.
globalThis.TabPilotUsagePanel = function ({ command, getContext }) {
  const section = document.getElementById("usage-section");
  const panel = document.getElementById("usage-panel");
  if (!section || !panel) return;
  panel.innerHTML = `
    <div class="usage-line">
      <span id="usage-scope"></span>
      <button id="usage-refresh" type="button">Refresh</button>
    </div>
    <p id="usage-status" class="help" role="status"></p>
    <div id="usage-report" hidden>
      <div id="usage-totals" class="usage-grid"></div>
      <p class="help" id="usage-performance"></p>
      <p class="help" id="usage-warning"></p>
      <details id="usage-pricing">
        <summary>Rates and spending limits</summary>
        <form id="usage-form">
          <label for="usage-model">Saved or recently used model</label>
          <select id="usage-model"></select>
          <p class="help">Enter USD per million tokens from your provider. Use 0 for free tokens. Current rates apply to earlier estimates too.</p>
          <div class="usage-grid">
            <label>Input rate ($)<input type="number" step="any" min="0" max="1000000" id="usage-input" placeholder="Unset"></label>
            <label>Output rate ($)<input type="number" step="any" min="0" max="1000000" id="usage-output" placeholder="Unset"></label>
          </div>
          <p class="help">Limits cover all models in this profile and execution mode. Leave blank for no limit.</p>
          <div class="usage-grid">
            <label>Daily limit ($)<input type="number" step="any" min="0" max="1000000" id="usage-daily" placeholder="None"></label>
            <label>Monthly limit ($)<input type="number" step="any" min="0" max="1000000" id="usage-monthly" placeholder="None"></label>
          </div>
          <p class="help">With a limit enabled, new calls stop at the limit or if rates or token counts are missing. Calls already in progress can exceed a limit.</p>
          <button type="submit" class="primary full-width" id="usage-save">Save rates and limits</button>
          <p class="help" id="usage-save-status" role="status"></p>
        </form>
      </details>
      <details open id="usage-provider-section">
        <summary>By provider this month</summary>
        <div id="usage-providers"></div>
      </details>
      <details open>
        <summary>By model this month</summary>
        <div id="usage-models"></div>
      </details>
      <details>
        <summary>Recent tasks</summary>
        <div id="usage-tasks"></div>
        <button id="usage-more" type="button" class="full-width">Show more</button>
      </details>
      <p class="help">Uses reported tokens and local calendar dates. Estimates exclude discounts, surcharges, model tests and standalone CLI calls. Specialists count separately. Average time includes waits on completed tasks.</p>
    </div>`;
  const $ = id => document.getElementById("usage-" + id);
  const el = (tag, text, className = "") => {
    const item = document.createElement(tag);
    item.className = className;
    item.textContent = text;
    return item;
  };
  const money = n => n > 0 && n < 0.0001 ? "<$0.0001" :
    n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
  const cost = stats => stats.unpriced || stats.missing ? (stats.usd ? money(stats.usd) + "+" : "—") : money(stats.usd);
  const counts = stats => `${stats.inputTokens.toLocaleString()} in · ${stats.outputTokens.toLocaleString()} out`;
  const duration = ms => ms < 1000 ? ms + " ms" : ms < 60000 ? (ms / 1000).toFixed(1) + "s" :
    Math.floor(ms / 60000) + "m " + Math.floor(ms / 1000 % 60) + "s";
  const performance = stats => !stats.finished ? "" :
    `${stats.completed}/${stats.finished} completed (${Math.round(stats.completed / stats.finished * 100)}%)` +
      (stats.completed ? " · " + duration(Math.round(stats.durationMs / stats.completed)) + " avg" : "");
  const modelKey = item => JSON.stringify([item.provider, item.model]);
  const modelName = item => item.provider + " · " + item.model;
  const contextKey = ({ executionMode, connected, sessionId, settings }) =>
    JSON.stringify([executionMode, connected, sessionId, settings?.provider, settings?.model]);
  const label = { chat: "Chat", scheduled: "Scheduled", research: "Specialist", comparison: "Comparison", extraction: "Extraction" };
  let context, version = 0, report, count = 6, dirty = false, saving = false;

  function summary(title, stats, limit) {
    const box = el("div", "", "usage-tile");
    box.append(el("span", title), el("strong", cost(stats)), el("span",
      (stats.inputTokens + stats.outputTokens).toLocaleString() + " tokens"));
    if (limit) {
      const progress = document.createElement("progress");
      progress.max = limit;
      progress.value = Math.min(stats.usd, limit);
      progress.setAttribute("aria-label", title + " estimated spend");
      box.append(progress, el("span", money(limit) + " limit"));
    }
    return box;
  }
  function row(name, stats, detail) {
    const item = el("article", "", "usage-row");
    const line = el("div", "", "usage-line");
    line.append(el("strong", name), el("strong", cost(stats)));
    item.append(line, el("p", counts(stats) + " · " + stats.calls + (stats.calls === 1 ? " call" : " calls")));
    if (detail) item.append(el("p", detail));
    if (stats.missing || stats.unpriced) item.append(el("p", stats.unpriced ? "Rates needed" : "Some token counts unavailable", "usage-alert"));
    return item;
  }
  function tasks() {
    const jobs = new Map((getContext().jobs ?? []).map(job => [job.id, job.prompt]));
    $("tasks").replaceChildren();
    for (const task of report.recent.slice(0, count)) {
      const title = jobs.get(task.id)?.slice(0, 100) || label[task.kind] + " · " + task.id.slice(0, 8);
      const item = row(title, task, modelName(task));
      item.append(el("p", new Date(task.startedAt).toLocaleString() + " · " + task.status + " · " + duration(task.durationMs)));
      $("tasks").append(item);
    }
    if (!report.recent.length) $("tasks").append(el("p", "No tracked tasks yet.", "help"));
    $("more").hidden = count >= report.recent.length;
  }
  function fillRates() {
    const price = report.rates.find(item => modelKey(item) === $("model").value);
    $("input").value = price?.inputUsd ?? "";
    $("output").value = price?.outputUsd ?? "";
  }
  function render(selected) {
    $("report").hidden = false;
    $("totals").replaceChildren(summary("Today", report.today, report.dailyUsd), summary("This month", report.month, report.monthlyUsd));
    $("performance").textContent = ["This month", counts(report.month), performance(report.month)].filter(Boolean).join(" · ");
    const current = getContext().settings;
    const needsRates = (report.dailyUsd || report.monthlyUsd) && current &&
      !report.rates.some(item => modelKey(item) === modelKey(current));
    $("warning").textContent = report.unsaved ? "Usage is temporarily unsaved. Check available storage." :
      report.blocked || (needsRates ? "Set rates for the current model before running another task." :
        report.month.unpriced ? "Add rates to estimate costs for all models." :
        report.month.missing ? "The provider omitted some token counts. Totals are incomplete." : "");
    $("provider-section").hidden = !report.providers?.length || report.models.length < 2;
    $("providers").replaceChildren();
    const tokens = report.month.inputTokens + report.month.outputTokens;
    for (const item of report.providers ?? []) {
      const { inputTokens, outputTokens } = item.month;
      const share = tokens ? Math.round((inputTokens + outputTokens) / tokens * 100) : 0;
      const provider = row(item.provider + (tokens ? " · " + share + "% of tokens" : ""), item.month, performance(item.month));
      if (tokens) {
        const bar = document.createElement("progress");
        bar.max = tokens;
        bar.value = inputTokens + outputTokens;
        bar.setAttribute("aria-label", item.provider + " token share");
        provider.append(bar);
      }
      $("providers").append(provider);
    }
    $("models").replaceChildren();
    for (const item of report.models) $("models").append(row(modelName(item), item.month, performance(item.month)));
    if (!report.models.length) $("models").append(el("p", "Run a task to see usage by provider and model.", "help"));
    tasks();
    if (dirty) return;
    const choices = new Map();
    for (const item of [getContext().settings, ...report.models, ...report.rates, ...report.recent])
      if (item?.provider && item.model) choices.set(modelKey(item), modelName(item));
    $("model").replaceChildren();
    for (const [key, name] of choices) {
      const option = el("option", name);
      option.value = key;
      $("model").append(option);
    }
    if (choices.has(selected)) $("model").value = selected;
    fillRates();
    $("daily").value = report.dailyUsd ?? "";
    $("monthly").value = report.monthlyUsd ?? "";
  }
  async function load(settings) {
    const { connected, executionMode } = getContext();
    const request = ++version;
    $("scope").textContent = executionMode === "extension" ? "In this extension" : "Developer server";
    if (!connected) {
      $("report").hidden = true;
      $("status").textContent = "Connect TabPilot to view usage.";
      return;
    }
    const message = settings ? $("save-status") : $("status");
    message.textContent = settings ? "Saving…" : "Loading usage…";
    $("refresh").disabled = true;
    $("save").disabled = true;
    saving = Boolean(settings);
    if (saving) for (const input of $("form").querySelectorAll("input, select")) input.disabled = true;
    try {
      const result = await command(settings ? "usage-settings" : "usage-report", { executionMode, ...settings });
      if (request !== version || context !== contextKey(getContext())) return;
      if (!result?.usage) throw new Error("Usage is unavailable. Reload TabPilot and restart the developer server if in use.");
      report = result.usage;
      if (settings) dirty = false;
      render($("model").value);
      message.textContent = settings ? "Rates and limits saved." : "";
    } catch (error) {
      if (request === version) message.textContent = error.message;
    } finally {
      if (request === version) {
        $("refresh").disabled = false;
        $("save").disabled = false;
        for (const input of $("form").querySelectorAll("input, select")) input.disabled = false;
        saving = false;
      }
    }
  }
  function sync(force = false) {
    const key = contextKey(getContext());
    if (context !== key) {
      version++;
      context = key;
      report = null;
      dirty = saving = false;
      count = 6;
      $("report").hidden = true;
      $("model").replaceChildren();
      $("tasks").replaceChildren();
      $("save-status").textContent = "";
      force = true;
    }
    if (section.open && force && !saving) void load();
  }
  section.addEventListener("toggle", () => sync(true));
  $("refresh").addEventListener("click", () => sync(true));
  $("more").addEventListener("click", () => { count += 6; tasks(); });
  $("model").addEventListener("change", () => { fillRates(); $("save-status").textContent = ""; });
  $("form").addEventListener("input", () => { dirty = true; $("save-status").textContent = ""; });
  $("form").addEventListener("submit", event => {
    event.preventDefault();
    if (saving || !report || !$("model").value) return;
    const [provider, model] = JSON.parse($("model").value);
    const value = id => $(id).value === "" ? null : Number($(id).value);
    void load({ provider, model, inputUsd: value("input"), outputUsd: value("output"),
      dailyUsd: value("daily"), monthlyUsd: value("monthly") });
  });
  return { sync };
};
