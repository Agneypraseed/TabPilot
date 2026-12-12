(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(globalThis.location?.search || "");
  document.documentElement.dataset.presentation = params.has("popup")
    ? "popup"
    : "workspace";
  const sourceWindow = params.get("window");
  let contextWindowId = sourceWindow && /^\d+$/.test(sourceWindow)
    ? Number(sourceWindow)
    : null;
  let incognitoWindow = chrome.extension?.inIncognitoContext === true;
  let contextWindowPromise;
  const initialTab = Number(params.get("tab"));
  let initialTarget = true;
  let connected = false,
    agent = null,
    tabs = [],
    selected = null;
  // Retain the existing wire value for saved tasks and older bridges.
  const mode = "browser";
  let executionMode = "extension";
  let executionModeDirty = false;
  let runtimeSettings = { configuredFields: [] };
  let modelTestTarget = null;
  let testingModel = false;
  const credentialEdits = new Set();
  let settingsDirty = false,
    accessBusy = false,
    busy = false,
    screenshotData = "",
    rendered = "";
  let workspaceView = "agent",
    historySection = "runs",
    historyOrigin = null,
    historyRun = null,
    historyWorker = null,
    historyParent = null,
    historyTab = null,
    historyNext = null,
    historyBusy = false,
    historyReload = false,
    historyRevision = -1;
  let reviewFocusId;
  let historyDeletion;
  const recoveryDrafts = new Map();
  let scopedTaskView = false, pinnedTaskId, viewRefresh, refreshingView = false, refreshRequested = false;
  const panelView = () => ({ tabId: selected?.id ?? null, ...(pinnedTaskId ? { taskId: pinnedTaskId } : {}) });
  const viewMatches = state => !scopedTaskView || (state?.view?.tabId === (selected?.id ?? null) && state?.view?.taskId === pinnedTaskId);
  const viewCommands = new Set(["start", "task-create", "task-resume", "task-cancel", "task-retry-repeat", "select-tab",
    "clear", "pause", "resume", "stop", "steer", "settings", "human-response"]);
  const active = () => viewMatches(agent) &&
    ["running", "pausing", "paused", "needs-input", "waiting-for-worker", "stopping"].includes(
      agent?.status,
    );
  const attentionCards = new Map();
  const usage = globalThis.TabPilotUsagePanel?.({ command, getContext: () =>
    ({ executionMode, connected, settings: agent?.settings, sessionId: agent?.sessionId, jobs: agent?.jobs }) });
  const dataTools = globalThis.TabPilotDataTools?.({
    request, showData: () => showWorkspaceView("data"),
    getContext: () => ({ tabs, selected, connected, executionMode, ready: providerReady(),
      settings: agent?.settings, sessionId: agent?.sessionId })
  });
  const workflows = globalThis.TabPilotWorkflows?.({
    getContext: () => ({ executionMode, selected, incognito: incognitoWindow, connected,
      ready: Boolean(agent?.jobs && agent.providers?.some(p => p.id === agent.settings?.provider && p.configured)) }),
    async run(input) {
      const tab = selected;
      if (!tab?.enabled || !connected) throw new Error("Select an enabled tab to run this workflow.");
      await command("task-create", { ...input, tabId: tab.id, tabTitle: tab.title, mode });
      if (workspaceView === "workflows" && selected?.id === tab.id) showWorkspaceView("tasks");
      notice("Workflow added to Tasks.", true);
    },
    schedule(input) {
      if ($("schedule-prompt").value.trim() && $("schedule-prompt").value !== input.prompt)
        throw new Error("Finish or clear the current schedule draft in Tasks first.");
      $("schedule-prompt").value = input.prompt;
      $("schedule-stages").value = String(input.maxStages);
      $("schedule-research").checked = input.allowResearch;
      $("schedule-at").value = "";
      $("schedule-repeat").value = "0";
      showWorkspaceView("tasks");
      document.querySelector(".schedule-details").open = true;
      $("schedule-at").focus();
      notice("Choose a start time and repeat interval, then schedule the task.", true);
    }
  });
  function saveWorkflow(job) {
    showWorkspaceView("workflows");
    workflows?.saveTask(job);
  }
  function completedTask() {
    return viewMatches(agent) && agent?.jobs?.find(job =>
      job.id === agent.taskId && job.tabId === selected?.id && job.status === "completed" && !job.parentTaskId);
  }
  $("save-workflow").addEventListener("click", () => {
    const job = completedTask();
    if (job) saveWorkflow(job);
  });
  const taskView = globalThis.TabPilotTaskView ? new globalThis.TabPilotTaskView({ document, command,
    selected: () => selected, notice, mode: () => mode, viewTrace: openTaskTrace, saveWorkflow,
    reviewTask: job => {
      reviewFocusId = job.id;
      showHistorySection("review");
      showWorkspaceView("history");
      renderTaskProgress();
    },
    viewAgent: async job => {
      selected = tabs.find(tab => tab.id === job.tabId) || selected;
      if (!selected || selected.id !== job.tabId) throw new Error("This tab is no longer open. Review and resume on a selected tab instead.");
      $("target-tab").value = String(selected.id);
      if (scopedTaskView) pinnedTaskId = job.id;
      await command("select-tab", { tabId: selected.id });
      if ((agent.taskId !== job.id || !agent.runId) && job.runId) {
        pinnedTaskId = undefined;
        openTaskTrace(job);
        return;
      }
      showWorkspaceView("agent");
    }
  }) : null;
  function renderAttention(requests = []) {
    const ids = new Set(requests.map((request) => request.id));
    for (const [id, card] of attentionCards)
      if (!ids.has(id)) {
        card.remove();
        attentionCards.delete(id);
      }
    for (const pending of requests) {
      if (attentionCards.has(pending.id)) { renderAlertDelivery(attentionCards.get(pending.id), pending); continue; }
      const card = document.createElement("article");
      card.className = "attention-card";
      const title = document.createElement("h3");
      title.textContent =
        pending.kind === "approval"
          ? "Approve an action"
          : pending.kind === "handoff"
            ? "Your help is needed"
            : "The agent has a question";
      const question = document.createElement("p");
      question.textContent = pending.question;
      const detail = document.createElement("p");
      detail.className = "help";
      detail.textContent = pending.detail || "";
      const tabLabel = document.createElement("small");
      const job = agent?.jobs?.find(job => job.runId === pending.runId);
      tabLabel.textContent = job?.parentTaskId ? `Specialist · ${job.prompt.slice(0, 100)}` :
        tabs.find(tab => tab.id === pending.tabId)?.title || `Tab ${pending.tabId}`;
      card.append(tabLabel, title, question, detail);
      const delivery = document.createElement("p");
      delivery.className = "help alert-delivery";
      delivery.setAttribute("role", "status");
      card.append(delivery);
      renderAlertDelivery(card, pending);
      let input;
      if (pending.kind === "information") {
        input = document.createElement("textarea");
        input.maxLength = 12000;
        input.placeholder = "Your reply";
        input.setAttribute("aria-label", "Reply to agent");
        card.append(input);
      }
      const actions = document.createElement("div");
      actions.className = "attention-actions";
      const decisions =
        pending.kind === "approval"
          ? [
              ["approve", "Approve once"],
              ["deny", "Decline"],
            ]
          : pending.kind === "handoff"
            ? [
                ["done", "Done, continue"],
                ["deny", "Cannot continue"],
              ]
            : [
                ["answer", "Send reply"],
                ["deny", "Decline"],
              ];
      for (const [decision, label] of decisions) {
        const button = document.createElement("button");
        button.textContent = label;
        if (decision !== "deny") button.className = "primary";
        button.addEventListener("click", async () => {
          const buttons = [...actions.querySelectorAll("button")];
          for (const item of buttons) item.disabled = true;
          try {
            await command("human-response", {
              id: pending.id,
              runId: pending.runId,
              decision,
              ...(input ? { text: input.value } : {}),
            });
            notice("");
          } catch (error) {
            notice(error.message);
          } finally {
            for (const item of buttons) item.disabled = false;
          }
        });
        actions.append(button);
      }
      card.append(actions);
      $("attention-requests").append(card);
      attentionCards.set(pending.id, card);
    }
    $("attention-requests").hidden = !requests.length;
  }
  function renderAlertDelivery(card, request) {
    const element = card.querySelector(".alert-delivery");
    if (!element) return;
    const delivery = agent?.notificationDeliveries?.find(item => item.requestId === request.id);
    const status = runtimeSettings.notificationStatus?.telegram;
    const lines = (delivery?.results || []).map(item => {
      const name = item.channel === "telegram" ? "Telegram" : "Email";
      return item.status === "sending" ? `${name}: sending alert…`
        : item.accepted ? `${name} accepted the alert. Reply here in TabPilot.`
        : `${name} alert failed: ${item.error || "Check the channel settings."}`;
    });
    if (!lines.length && status?.invalid) lines.push("Telegram alert was not sent: the saved bot token or chat ID has an invalid format. Check Settings.");
    element.textContent = lines.join(" ");
    element.hidden = !lines.length;
  }
  const labels = {
    request_user_help: "Asking for your help",
    delegate_research: "Starting a research specialist",
    collect_worker_result: "Collecting specialist findings",
    complete_task: "Recording verified completion",
    browser_download: "Starting a download",
    browser_download_status: "Checking download progress",
    browser_download_cancel: "Canceling a download",
    browser_download_local: "Saving a public file locally",
    browser_download_local_status: "Checking local download progress",
    browser_download_local_cancel: "Canceling a local download",
    browser_tabs: "Finding your tab",
    browser_snapshot: "Reading the page",
    browser_click: "Clicking an element",
    browser_fill: "Typing into a field",
    browser_select: "Selecting an option",
    browser_press: "Pressing a key",
    browser_scroll: "Scrolling the page",
    browser_navigate: "Navigating",
    browser_back: "Going back",
    browser_forward: "Going forward",
    browser_reload: "Reloading",
    browser_focus: "Showing your tab",
    browser_open: "Opening a tab",
    browser_close: "Closing a tab",
    browser_wait: "Waiting for the page",
    browser_dialog: "Responding to a dialog",
    browser_screenshot: "Observing the browser",
    browser_pointer: "Moving the pointer",
  };
  const providerLabels = {
    openai: "OpenAI",
    meta: "Meta",
    gemini: "Gemini",
    claude: "Claude",
    "openai-compatible": "OpenAI compatible",
  };
  const providerKeys = { openai: "OPENAI_API_KEY", meta: "META_API_KEY", gemini: "GOOGLE_GENERATIVE_AI_API_KEY", claude: "ANTHROPIC_API_KEY", "openai-compatible": "COMPATIBLE_API_KEY" };
  const credentialInputs = { "telegram-token": "TELEGRAM_BOT_TOKEN", "telegram-chat": "TABPILOT_TELEGRAM_CHAT_ID", "resend-key": "RESEND_API_KEY", "email-from": "TABPILOT_EMAIL_FROM", "email-to": "TABPILOT_EMAIL_TO" };
  const metaModels = [$("meta-ember"), $("meta-spark")];
  const defaults = { openai: "gpt-6-luna", meta: $("meta-ember").dataset.model };

  const highlights = $("action-highlights");
  let highlightRevision = 0;
  const showHighlights = value => {
    highlights.checked = value !== false;
    $("highlights-status").textContent = highlights.checked
      ? "Show what TabPilot reads, clicks and fills. Applies immediately across tabs."
      : "Page highlights are off across all tabs.";
  };
  chrome.storage.local?.get("tabPilotHighlights").then(values => {
    if (!highlightRevision) showHighlights(values.tabPilotHighlights);
  }).catch(() => { $("highlights-status").textContent = "Could not read the highlight preference."; });
  highlights.addEventListener("change", async () => {
    ++highlightRevision;
    highlights.disabled = true;
    const enabled = highlights.checked;
    try {
      await chrome.storage.local.set({ tabPilotHighlights: enabled });
      showHighlights(enabled);
    } catch {
      showHighlights(!enabled);
      $("highlights-status").textContent = "Could not save this preference. Try again.";
    } finally { highlights.disabled = false; }
  });

  function notice(text, success = false) {
    $("notice").textContent = text;
    $("notice").className = success ? "success" : "";
    $("notice").hidden = !text;
  }
  async function request(type, params = {}) {
    const response = await chrome.runtime.sendMessage({ type, ...params });
    if (response?.ok === false)
      throw new Error(response.error || "Request failed.");
    return response;
  }
  async function command(method, payload = {}) {
    if (scopedTaskView && viewCommands.has(method)) payload = { ...payload, view: panelView() };
    const result = await request("tabpilot:agent", { method, payload });
    if (result.state) {
      if (method === "task-resume" && result.state.view?.tabId === selected?.id && result.state.view?.taskId)
        pinnedTaskId = result.state.view.taskId;
      receive(result.state);
    }
    return result;
  }
  function host(url) {
    try {
      return new URL(url).host;
    } catch {
      return "Browser tab";
    }
  }
  function renderReply(element, text) {
    if (globalThis.TabPilotMarkdown) TabPilotMarkdown.render(element, text);
    else element.textContent = text || "";
    dataTools?.addExports(element);
  }
  function showSettings(show) {
    if ($("notice").classList.contains("success")) notice("");
    $("settings-view").hidden = !show;
    $("agent-view").hidden = show;
    $("back").hidden = !show;
    document.body.classList.toggle("settings-open", show);
    if (show) {
      fillSettings();
      usage?.sync(true);
      void refreshRuntimeSettings().catch(error => notice(error.message));
      $("settings-view").scrollTop = 0;
    }
  }
  function showWorkspaceView(view) {
    if (view !== workspaceView && $("notice").classList.contains("success")) notice("");
    workspaceView = view;
    for (const name of ["agent", "tasks", "workflows", "data", "history"]) {
      if (name !== "agent") $(name + "-view").hidden = view !== name;
      $(name + "-tab").setAttribute("aria-pressed", String(view === name));
    }
    for (const id of ["conversation", "composer-area"])
      $(id).hidden = view !== "agent";
    if (view === "workflows") workflows?.sync(true);
    if (view === "data") dataTools?.sync(true);
    if (view === "tasks") taskView?.render(agent, connected);
    if (view === "history") {
      if (historyTab !== selected?.id) resetHistory();
      refreshHistory();
    }
  }
  function resetHistory() {
    historyDeletion = undefined;
    historyWorker = null;
    historyParent = null;
    historyOrigin = null;
    historyTab = selected?.id;
    historyRun = null;
    historyNext = null;
    $("history-content").replaceChildren();
    $("history-more").hidden = true;
    $("history-back").hidden = true;
    $("history-delete").hidden = true;
    $("history-delete-confirmation").hidden = true;
  }
  function showHistorySection(section) {
    historySection = section;
    for (const name of ["runs", "review"]) {
      $(`history-${name}`).hidden = name !== section;
      $(`history-${name}-tab`).setAttribute("aria-pressed", String(name === section));
    }
  }
  function openTaskTrace(job) {
    const origin = { view: workspaceView, section: historySection };
    resetHistory();
    historyOrigin = origin;
    showHistorySection("runs");
    historyWorker = job;
    historyRun = { runId: job.runId, task: job.prompt, status: job.status };
    showWorkspaceView("history");
  }
  function historyTime(time) {
    return new Date(time).toLocaleString([], {
      dateStyle: "medium",
      timeStyle: "short",
    });
  }
  function historyRunRow(run) {
    const button = document.createElement("button");
    button.className = "history-run";
    const title = document.createElement("strong");
    title.textContent = run.task || "Browser activity";
    const meta = document.createElement("small");
    meta.textContent = `${historyTime(run.startedAt)} · ${run.source === "workspace" ? "Workspace" : (run.source || "API").toUpperCase()}${run.model ? ` · ${run.model}` : ""}`;
    const status = document.createElement("span");
    status.className = "history-badge";
    status.textContent = run.status;
    button.append(title, meta, status);
    button.addEventListener("click", () => {
      historyRun = run;
      historyNext = null;
      $("history-content").replaceChildren();
      refreshHistory();
    });
    if (!run.specialists?.length) return button;
    const group = document.createElement("div");
    group.className = "history-run-group";
    group.append(button, historySpecialistLinks(run));
    return group;
  }
  function historySpecialistLinks(parent) {
    const group = document.createElement("section");
    group.className = "history-specialists";
    group.append(taskText("h3", "Research specialists"));
    for (const worker of parent.specialists) {
      const label = worker.stage ? `${worker.prompt} · Stage ${worker.stage}` : worker.prompt;
      const button = taskText("button", label);
      button.type = "button";
      button.className = "secondary";
      button.addEventListener("click", () => {
        historyParent = { run: parent, job: historyRun?.runId === parent.runId ? historyWorker : null };
        historyWorker = worker;
        historyRun = { runId: worker.runId, task: label, status: worker.status };
        historyNext = null;
        $("history-content").replaceChildren();
        refreshHistory();
      });
      group.append(button);
    }
    return group;
  }
  function historyEventRow(event, tabId, runId) {
    const row = document.createElement("section");
    row.className = `history-event ${event.phase === "error" || event.kind === "error" ? "error" : ""}`;
    const time = document.createElement("small");
    time.textContent = historyTime(event.time);
    row.append(time);
    if (event.kind === "tool") {
      const details = document.createElement("details"),
        summary = document.createElement("summary"),
        pre = document.createElement("pre");
      summary.textContent = `${labels[event.tool] || labels[`browser_${event.tool}`] || event.tool} · ${event.phase || "complete"}`;
      pre.textContent = JSON.stringify(
        event.arguments !== undefined
          ? { arguments: event.arguments }
          : { result: event.result },
        null,
        2,
      );
      details.append(summary, pre);
      row.append(details);
    } else {
      const label = document.createElement("strong");
      label.textContent =
        {
          user: "You",
          assistant: "Agent",
          attention: "Needs attention",
          status: "Status",
          error: "Error",
        }[event.kind] || "Activity";
      const text = document.createElement(event.kind === "assistant" ? "div" : "p");
      if (event.kind === "assistant") renderReply(text, event.text);
      else text.textContent = event.text || "";
      row.append(label, text);
      if (event.detail) {
        const detail = document.createElement("p");
        detail.className = "help";
        detail.textContent = event.detail;
        row.append(detail);
      }
    }
    const images = new Map();
    function collect(value) {
      if (!value || typeof value !== "object") return;
      if (value.artifactId && value.mimeType?.startsWith("image/"))
        images.set(value.artifactId, value);
      for (const item of Object.values(value))
        if (item && typeof item === "object") collect(item);
    }
    collect(event);
    for (const artifact of images.values()) {
      const button = document.createElement("button");
      button.textContent = "View screenshot";
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          const response = await command("history-image", {
            tabId,
            runId,
            ...(historyWorker?.id ? { taskId: historyWorker.id } : {}),
            artifactId: artifact.artifactId,
          });
          if ((historyWorker?.tabId ?? selected?.id) !== tabId || historyRun?.runId !== runId) return;
          const image = response.history;
          $("large-screenshot").src =
            `data:${image.mimeType};base64,${image.data}`;
          $("image-dialog").showModal();
        } catch (error) {
          notice(error.message);
        } finally {
          button.disabled = false;
        }
      });
      row.append(button);
    }
    return row;
  }
  async function refreshHistory(append = false) {
    $("history-tab-label").textContent = historyWorker ? historyWorker.parentTaskId ? "Research specialist" : "Saved task" : selected?.title || "Choose a tab";
    $("history-context").textContent = historyWorker ? "Saved observations from this task's browser tab." : "Only this tab. Saved locally, including page observations.";
    if (historySection !== "runs") return;
    const backLabel = historyOrigin?.view === "history" ? "← Back to review" : historyOrigin?.view === "tasks" ? "← Back to tasks" : "← Back to chat";
    $("history-back").textContent = historyParent ? "← Coordinator trace" : historyWorker ? backLabel : "← All runs for this tab";
    $("history-back").hidden = !historyRun;
    renderHistoryDelete();
    if (!connected || (!selected && !historyWorker) || !agent?.historyAvailable) {
      $("history-status").textContent = !connected
        ? executionMode === "bridge" ? "Connect the developer server to view its History." : "Starting extension History…"
        : !selected
          ? "Choose a browser tab."
          : "History is not available from this runtime.";
      return;
    }
    if (historyBusy) {
      historyReload = true;
      return;
    }
    historyBusy = true;
    $("history-more").disabled = true;
    const tabId = historyWorker?.tabId ?? selected.id,
      runId = historyRun?.runId;
    const offset = append ? historyNext : 0;
    $("history-status").textContent = "Loading history…";
    try {
      const response = await command(
        runId ? "history-events" : "history-list",
        { tabId, ...(runId ? { runId } : {}), ...(historyWorker?.id ? { taskId: historyWorker.id } : {}), offset: offset || 0 },
      );
      if (
        (historyWorker?.tabId ?? selected?.id) !== tabId ||
        historyRun?.runId !== runId ||
        workspaceView !== "history" || historySection !== "runs"
      )
        return;
      const data = response.history;
      if (runId && data.run) historyRun = data.run;
      renderHistoryDelete();
      if (!append) $("history-content").replaceChildren();
      $("history-back").hidden = !runId;
      if (!append && runId && historyRun.specialists?.length) $("history-content").append(historySpecialistLinks(historyRun));
      const records = runId ? data.events : data.runs;
      for (const record of records)
        $("history-content").append(
          runId ? historyEventRow(record, tabId, runId) : historyRunRow(record),
        );
      historyNext = data.nextOffset;
      $("history-more").hidden = historyNext === null;
      $("history-status").textContent =
        agent.historyWarning ||
        (runId
          ? `${historyRun.task} · ${historyRun.status}`
          : records.length || append
            ? "Runs for this tab, newest first."
            : "No activity recorded for this tab yet.");
    } catch (error) {
      if ((historyWorker?.tabId ?? selected?.id) === tabId && historyRun?.runId === runId)
        $("history-status").textContent = error.message;
    } finally {
      historyBusy = false;
      $("history-more").disabled = false;
      if (historyReload) {
        historyReload = false;
        if (workspaceView === "history") refreshHistory();
      }
    }
  }
  function historyDeleteTarget() {
    const tabId = historyWorker?.tabId ?? selected?.id;
    return connected && agent?.historyCanDelete && Number.isInteger(tabId) && historyRun?.runId &&
      ["completed", "error", "failed", "stopped", "interrupted", "cancelled"].includes(historyRun.status)
      ? { tabId, runId: historyRun.runId, ...(historyWorker?.id ? { taskId: historyWorker.id } : {}) } : null;
  }
  function renderHistoryDelete() {
    const target = historyDeleteTarget();
    if (historyDeletion && JSON.stringify(historyDeletion) !== JSON.stringify(target)) historyDeletion = undefined;
    $("history-delete").hidden = !target || Boolean(historyDeletion);
    $("history-delete-confirmation").hidden = !historyDeletion;
  }
  function fillSettings() {
    if (!agent?.settings || settingsDirty) return;
    const s = agent.settings;
    $("provider").value = s.provider;
    $("model").value = s.model;
    $("max-turns").value = s.maxTurns;
    $("max-task-turns").value = s.maxTaskTurns ?? 120;
    $("task-timeout").value = Math.ceil((s.maxTaskActiveMs ?? 900000) / 60000);
    $("history-retention").value = String(s.historyRetentionDays ?? 0);
    $("approval-mode").value = s.approvalMode || "important";
    $("sound-alerts").checked = s.soundAlerts !== false;
    $("download-directory").value = s.downloadDirectory || "";
    if (
      ![...$("timeout").options].some(
        (option) => Number(option.value) === s.timeoutMs,
      )
    ) {
      const option = document.createElement("option");
      option.value = s.timeoutMs;
      option.textContent = `${s.timeoutMs / 1000} seconds`;
      $("timeout").append(option);
    }
    $("timeout").value = String(s.timeoutMs);
    providerHelp();
  }
  function acceptRuntime(value) {
    if (!value) return;
    runtimeSettings = { ...runtimeSettings, ...value };
    if (["extension", "bridge"].includes(value.executionMode)) executionMode = value.executionMode;
    if (!executionModeDirty) $("execution-mode").value = executionMode;
    if (!settingsDirty) {
      $("remember-credentials").checked = runtimeSettings.rememberCredentials === true;
      $("compatible-base-url").value = runtimeSettings.compatibleBaseUrl || "";
    }
    renderRuntimeSettings();
  }
  async function refreshRuntimeSettings() {
    const result = await command("runtime-settings");
    acceptRuntime(result.runtime || result.state?.runtime);
  }
  function renderRuntimeSettings() {
    const local = executionMode === "extension";
    $("extension-credentials").hidden = !local;
    $("notification-settings").hidden = !local;
    $("test-telegram").disabled = !connected || !local;
    $("check-telegram").disabled = !connected || !local;
    $("credential-storage").hidden = !local;
    $("developer-bridge").hidden = local;
    $("apply-execution-mode").disabled = active();
    const fields = runtimeSettings.configuredFields || [];
    $("settings-storage-scope").textContent = executionMode === "bridge"
      ? "The developer server keeps its own settings. Starting a new chat does not reset them."
      : runtimeSettings.rememberCredentials
        ? "Saved on this device, including after restarting Chrome. New chats and switching tabs keep these settings."
        : "Saved for this browser session. New chats and switching tabs keep these settings. Enable Remember credentials below to keep them after restarting Chrome.";
    for (const [id, name] of Object.entries(credentialInputs)) renderSavedCredential(id, fields.includes(name), runtimeSettings.savedValues?.[name]);
    $("telegram-status").textContent = runtimeSettings.notificationStatus?.telegram?.invalid ? "Saved Telegram settings have an invalid format. Use the raw bot token and a numeric chat ID, then send a test alert." : ["TELEGRAM_BOT_TOKEN", "TABPILOT_TELEGRAM_CHAT_ID"].every(name => fields.includes(name))
      ? "Telegram settings saved. The bot must have received /start from this chat."
      : "Add a bot token and chat ID. Send /start to your bot first.";
    $("email-status").textContent = ["RESEND_API_KEY", "TABPILOT_EMAIL_FROM", "TABPILOT_EMAIL_TO"].every(name => fields.includes(name))
      ? "Email settings saved. Your sender must be allowed by Resend."
      : "Add a Resend key, sender and recipient. Test senders can only email your Resend account address.";
    providerHelp();
  }
  function providerConfigured(provider) {
    return (executionMode === "extension" && runtimeSettings.configuredFields?.includes(providerKeys[provider])) ||
      Boolean(agent?.providers?.find(p => p.id === provider)?.configured);
  }
  function providerHelp() {
    const provider = $("provider").value;
    const configured = providerConfigured(provider);
    renderModelControls();
    $("compatible-endpoint").hidden = provider !== "openai-compatible";
    renderSavedCredential("provider-key", configured);
    $("provider-key").placeholder = configured ? "Key saved · leave blank to keep it" : "Enter your API key";
    $("provider-help").textContent = executionMode === "bridge"
      ? configured ? "This provider’s key is configured on the developer server." : "Add this provider’s key to the server’s .env.local and restart that server."
      : configured ? "API key saved for all tabs and conversations. Use Change to replace it." : "Enter your own provider API key above, then save settings. No local server is needed.";
  }
  function modelTestStatus(status, message) {
    $("model-test-status").dataset.status = status;
    $("model-test-status").textContent = message;
  }
  function resetModelTest() {
    modelTestTarget = null;
    modelTestStatus("", "");
  }
  function renderModelControls() {
    const provider = $("provider").value;
    const model = $("model").value.trim();
    $("meta-models").hidden = provider !== "meta";
    for (const button of metaModels)
      button.setAttribute("aria-pressed", String(button.dataset.model === model));
    $("test-model").disabled = testingModel || !connected || (executionModeDirty && $("execution-mode").value !== executionMode);
    const target = modelTestTarget;
    if (target && (!connected || target.executionMode !== executionMode || target.provider !== provider ||
        target.model !== model || target.sessionId !== agent?.sessionId ||
        target.configured !== providerConfigured(provider) ||
        (executionMode === "extension" && provider === "openai-compatible" && target.savedEndpoint !== runtimeSettings.compatibleBaseUrl)))
      resetModelTest();
  }
  async function requestCompatibleEndpoint(replaceKey) {
    const address = $("compatible-base-url").value.trim();
    if (!address) throw new Error("Enter the compatible provider’s HTTPS API base URL.");
    let endpoint;
    try { endpoint = new URL(address); } catch {}
    if (endpoint?.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
      throw new Error("Use an HTTPS API base URL without credentials, a query, or a fragment. Local HTTP providers need developer server mode.");
    if (!replaceKey && providerConfigured("openai-compatible")) {
      let saved;
      try { saved = new URL(runtimeSettings.compatibleBaseUrl); } catch {}
      if (endpoint.href.replace(/\/+$/, "") !== saved?.href.replace(/\/+$/, ""))
        throw new Error("Enter a new API key to use a different compatible API base URL.");
    }
    const granted = await chrome.permissions.request({ origins: [endpoint.origin + "/*"] });
    if (!granted) throw new Error("Allow access to this provider’s API host before using it.");
    return address;
  }
  async function testModel() {
    if ($("test-model").disabled) return;
    const provider = $("provider").value, model = $("model").value.trim();
    const target = { executionMode, provider, model, sessionId: agent?.sessionId,
      configured: providerConfigured(provider), savedEndpoint: runtimeSettings.compatibleBaseUrl };
    modelTestTarget = target;
    testingModel = true;
    renderModelControls();
    modelTestStatus("pending", "Testing model…");
    try {
      if (!model) throw new Error("Enter a model ID to test.");
      const payload = { executionMode, provider, model };
      if (executionMode === "extension") {
        const key = $("provider-key").value.trim();
        if (key) payload.apiKey = key;
        else if (!target.configured || $("clear-provider-key").checked)
          throw new Error("Enter a provider API key to test this model.");
        if (provider === "openai-compatible")
          payload.compatibleBaseUrl = await requestCompatibleEndpoint(Boolean(key));
      }
      if (modelTestTarget !== target) return;
      const { check } = await command("model-test", payload);
      if (modelTestTarget !== target) return;
      if (!check?.message) throw new Error("Model test unavailable. Reload TabPilot and try again.");
      const elapsed = Number.isFinite(check.elapsedMs) ? ` (${check.elapsedMs} ms)` : "";
      modelTestStatus(check.ok ? "success" : "error", `${model}${elapsed} · ${check.message}`);
    } catch (error) {
      if (modelTestTarget === target) modelTestStatus("error", error.message);
    } finally {
      testingModel = false;
      renderModelControls();
    }
  }
  function renderSavedCredential(id, configured, displayValue) {
    const saved = configured && !credentialEdits.has(id);
    $(id).hidden = saved;
    $(id + "-saved").hidden = !saved;
    $(id + "-saved-value").textContent = displayValue || "••••••••  Saved";
  }
  for (const id of ["provider-key", ...Object.keys(credentialInputs)]) {
    $(id + "-change").addEventListener("click", () => {
      credentialEdits.add(id);
      renderSavedCredential(id, true);
      $(id).placeholder = "Enter replacement, or leave blank to keep saved value";
      $(id).focus();
    });
  }
  function clearCredentialInputs() {
    resetModelTest();
    credentialEdits.clear();
    $("provider-key").value = "";
    for (const id of Object.keys(credentialInputs)) $(id).value = "";
    for (const id of ["clear-provider-key", "clear-telegram", "clear-email"]) $(id).checked = false;
  }
  async function resolveContextWindow() {
    return contextWindowPromise ??= (async () => {
      try {
        const current = Number.isInteger(contextWindowId)
          ? await chrome.windows?.get?.(contextWindowId)
          : await chrome.windows?.getCurrent?.();
        if (Number.isInteger(current?.id)) contextWindowId = current.id;
        incognitoWindow ||= current?.incognito === true;
      } catch {}
      return contextWindowId;
    })();
  }
  async function refreshTabs(preferActive = false, activeTabId) {
    const activeQuery = Number.isInteger(contextWindowId)
      ? { active: true, windowId: contextWindowId }
      : { active: true, currentWindow: true };
    const [available, stored, current] = await Promise.all([
      chrome.tabs.query({}),
      TabPilotTabAccess.read(chrome),
      preferActive && activeTabId === undefined ? chrome.tabs.query(activeQuery) : [],
    ]);
    incognitoWindow ||= available.some(tab => tab.windowId === contextWindowId && tab.incognito === true);
    tabs = available.filter((tab) => TabPilotTabAccess.supported(tab.url) &&
      (!incognitoWindow || (Number.isInteger(contextWindowId) && tab.windowId === contextWindowId)));
    $("tab-access-help").textContent = incognitoWindow
      ? "Only web tabs in this incognito window are shown. Revoke access for any tab below."
      : "All web tabs have access by default. Revoke access for any tab below. Chrome-protected pages are unavailable.";
    $("settings-tab-list").setAttribute("aria-label", incognitoWindow ? "Access for this incognito window" : "Access for all open web tabs");
    const oldId = selected?.id;
    const oldTab = tabs.find((tab) => tab.id === oldId);
    const contextTabs = Number.isInteger(contextWindowId)
      ? tabs.filter((tab) => tab.windowId === contextWindowId)
      : tabs;
    const desired = active() && !agent?.jobs
      ? agent.tabId
      : preferActive
        ? (initialTarget && initialTab) || activeTabId || current.find(t => TabPilotTabAccess.supported(t.url))?.id || contextTabs.find((t) => t.active)?.id
        : oldId;
    initialTarget = false;
    selected =
      tabs.find((t) => t.id === desired) ??
      (preferActive && Number.isInteger(contextWindowId) && oldTab?.windowId !== contextWindowId ? null : oldTab) ??
      contextTabs.find((t) => t.active) ??
      contextTabs[0] ??
      (!preferActive && !Number.isInteger(contextWindowId) ? tabs.find((t) => t.active) ?? tabs[0] : null) ??
      null;
    tabs = tabs.map((tab) => ({
      ...tab,
      enabled: TabPilotTabAccess.enabled(stored, tab.id),
    }));
    selected = tabs.find((tab) => tab.id === selected?.id) ?? null;
    if (selected?.id !== oldId) pinnedTaskId = undefined;
    $("target-tab").replaceChildren();
    if (!tabs.length || (preferActive && Number.isInteger(contextWindowId) && !selected)) {
      const option = document.createElement("option");
      option.textContent = tabs.length ? "Choose a web tab" : "Open a web page";
      option.value = "";
      option.disabled = true;
      option.selected = true;
      $("target-tab").append(option);
    }
    for (const tab of tabs) {
      const option = document.createElement("option");
      option.value = String(tab.id);
      option.textContent = `${tab.title || "Web tab"} · ${host(tab.url)}`;
      $("target-tab").append(option);
    }
    if (selected) $("target-tab").value = String(selected.id);
    renderControls();
    if (scopedTaskView && !viewMatches(agent)) {
      renderMessages();
      queueViewRefresh();
    } else if (connected && agent?.jobs && selected && agent.selectedTabId !== selected.id)
      await command("select-tab", { tabId: selected.id });
    if (workspaceView === "history" && historyTab !== selected?.id) {
      resetHistory();
      refreshHistory();
    }
  }
  function renderControls() {
    usage?.sync();
    workflows?.sync(workspaceView === "workflows");
    dataTools?.sync(workspaceView === "data");
    $("save-workflow").hidden = !workflows || !completedTask();
    $("connection").classList.toggle("connected", connected);
    $("connection-label").textContent = connected
      ? executionMode === "extension" ? "In browser" : "Server connected"
      : executionMode === "extension" ? "Starting…" : "Server offline";
    $("settings-connection").textContent = executionMode === "extension"
      ? "The agent runs in this extension. No server connection is needed."
      : connected ? "Connected to your local developer server." : "Start your local server with npm start, then pair it below.";
    $("disconnect").hidden = executionMode !== "bridge" || !connected;
    $("pair-form").hidden = executionMode !== "bridge" || connected;
    renderRuntimeSettings();
    $("target-tab").disabled = (active() && !agent?.jobs) || !tabs.length;
    $("target-domain").textContent = selected
      ? host(selected.url)
      : "Choose a browser tab";
    for (const id of ["access-toggle"]) {
      $(id).setAttribute("aria-checked", String(Boolean(selected?.enabled)));
      $(id).disabled = !selected || accessBusy;
    }
    $("access-label").replaceChildren(
      "Access",
      document.createElement("br"),
      selected?.enabled ? "enabled" : "disabled",
    );
    renderTabAccess();
    $("run-controls").hidden = !connected || !active();
    $("run-status").textContent =
      {
        running: "Working…",
        pausing: "Pausing after this operation…",
        paused: "Paused · you have control",
        "needs-input": "Waiting for your reply",
        "waiting-for-worker": "Specialists are working…",
        stopping: "Stopping…",
      }[agent?.status] || "";
    $("pause").textContent = ["paused", "pausing"].includes(agent?.status)
      ? "▶ Resume"
      : "Ⅱ Pause";
    $("pause").disabled = ["stopping", "needs-input", "waiting-for-worker"].includes(agent?.status);
    $("stop").disabled = agent?.status === "stopping";
    $("new-chat").disabled = active() || !viewMatches(agent);
    $("send").disabled =
      busy ||
      !connected ||
      !agent ||
      !viewMatches(agent) ||
      !selected?.enabled ||
      ["stopping", "needs-input"].includes(agent?.status);
    $("send").setAttribute(
      "aria-label",
      active() ? "Send guidance" : "Send task",
    );
    $("task").placeholder = active()
      ? "Guide your agent…"
      : "What should I do next?";
    $("composer-hint").textContent = !connected
      ? executionMode === "bridge" ? "Connect the developer server in Settings to start." : "Starting the extension agent…"
      : !agent
        ? "Open Settings to configure the agent."
        : !agent.providers?.find(provider => provider.id === agent.settings?.provider)?.configured
          ? "Add your provider API key in Settings to start."
        : !selected?.enabled
          ? "Enable access on this tab to start."
          : agent?.status === "needs-input"
            ? "Answer the request above to continue."
            : active()
              ? "New guidance applies before the next action. Enter to send."
              : "The agent chooses page and visual tools as needed. Pause any time.";
    $("save-settings").disabled = !connected || !agent || active();
    if (agent?.settings) {
      $("model-label").replaceChildren(
        `${providerLabels[agent.settings.provider]} · ${agent.settings.model}`,
        Object.assign(document.createElement("span"), { textContent: "⌄" }),
      );
    } else $("model-label").textContent = executionMode === "bridge" ? "Connect developer server ⌄" : "Choose your model ⌄";
    taskView?.render(agent, connected);
    renderTaskProgress();
  }
  let tabAccessSignature = "";
  function renderTabAccess() {
    const signature = JSON.stringify(tabs.map(tab => [tab.id, tab.title, tab.url, tab.enabled, tab.active]));
    if (signature === tabAccessSignature) return;
    tabAccessSignature = signature;
    const list = $("settings-tab-list");
    list.replaceChildren();
    if (!tabs.length) { list.textContent = "No open web tabs."; return; }
    for (const tab of tabs) {
      const row = document.createElement("div"); row.className = "tab-access-row";
      const text = document.createElement("div"); text.className = "tab-access-title";
      const title = document.createElement("strong"); title.textContent = tab.title || host(tab.url);
      const url = document.createElement("span"); url.textContent = tab.url;
      text.append(title, url);
      const show = document.createElement("button"); show.textContent = "Show"; show.type = "button";
      show.addEventListener("click", async () => {
        try { await chrome.tabs.update(tab.id, { active: true }); await chrome.windows?.update(tab.windowId, { focused: true }); }
        catch (error) { notice(error.message); }
      });
      const toggle = document.createElement("button"); toggle.type = "button";
      toggle.textContent = tab.enabled ? "Revoke" : "Restore";
      toggle.setAttribute("aria-label", `${tab.enabled ? "Revoke" : "Restore"} access: ${tab.title || host(tab.url)}`);
      toggle.addEventListener("click", async () => {
        toggle.disabled = true;
        try {
          const response = await request("tabpilot:access", { tabId: tab.id, enabled: !tab.enabled });
          tab.enabled = response.enabled;
          await refreshTabs();
        } catch (error) { notice(error.message); }
        finally { toggle.disabled = false; }
      });
      row.append(text, show, toggle); list.append(row);
    }
  }
  function fillActivityRow(row, event) {
    row.replaceChildren();
    row.className = `activity ${event.phase}`;
    const content = document.createElement("div");
    content.className = "activity-content";
    const title = document.createElement("span");
    const normal = labels[event.tool] || event.tool.replace(/^browser_/, "");
    const action = {browser_fill:"type into the field",browser_click:"click the control",browser_select:"change the selection",browser_press:"press the key",browser_navigate:"open the page",browser_screenshot:"capture the page",browser_download:"start the download"}[event.tool];
    const target = event.targetName ? ` “${event.targetName}”` : "";
    const completed = {browser_fill:"Typed into the field",browser_click:"Clicked the control",browser_snapshot:"Read the page",browser_select:"Changed the selection",browser_press:"Pressed the key",browser_navigate:"Opened the page",browser_screenshot:"Captured the page",browser_download:"Started the download"};
    title.textContent = event.phase === "error" ? action ? `Couldn’t ${action}${target}` : `${normal} — step unsuccessful`
      : event.phase === "stopped" ? /declined/i.test(event.error || event.result?.error || "") ? "Request declined — task paused" : `${normal} — interrupted`
      : (event.phase === "complete" ? completed[event.tool] || normal : normal) + target;
    content.append(title);
    const reason = event.error || event.result?.error;
    if(event.phase === "error" || event.phase === "stopped") {
      const hint = document.createElement("p");
      hint.className = "activity-hint";
      hint.textContent = event.phase === "stopped" ? "No automatic retry. Review the task before continuing."
        : /STALE_|stale|page changed|reference.*expired/i.test(reason || "") ? "The page changed, so this step needs a fresh view."
        : /obscured|covered|intercept/i.test(reason || "") ? "Another element was covering the control."
        : /access disabled|revoked|permission/i.test(reason || "") ? "This step was blocked by tab access or an approval requirement."
        : "This step did not finish. It does not by itself mean the whole task failed.";
      content.append(hint);
      if(reason) {
        const details = document.createElement("details"), summary = document.createElement("summary"), text = document.createElement("p");
        summary.textContent = "Details";text.textContent = reason;
        details.append(summary,text);content.append(details);
      }
    }
    const time = document.createElement("span");time.className = "time";
    time.textContent = new Date(event.time).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"});
    row.append(content,time);
  }
  const taskStatuses = { "needs-input": "Needs your input", "waiting-for-tab": "Waiting for tab",
    "waiting-for-worker": "Waiting for specialists", running: "Working", completed: "Completed",
    failed: "Failed", paused: "Paused", cancelled: "Cancelled", interrupted: "Interrupted",
    queued: "Queued", scheduled: "Scheduled", continuing: "Continuing" };
  function taskText(tag, value) {
    const element = document.createElement(tag);
    element.textContent = value;
    return element;
  }
  function taskTraceButton(job) {
    const button = taskText("button", "View trace");
    button.type = "button";
    button.className = "secondary";
    button.addEventListener("click", () => openTaskTrace(job));
    return button;
  }
  function taskDetail(job) {
    const request = agent?.requests?.find(request => request.runId === job.runId && request.tabId === job.tabId);
    if (request) return request.question;
    if (["paused", "completed", "failed", "interrupted"].includes(job.status) && job.summary) return job.summary;
    if (job.status === "waiting-for-worker") return "Waiting for research findings.";
    return labels[job.activity] || job.activity || job.summary || "Waiting for the first update.";
  }
  function providerReady() {
    return Boolean(agent?.providers?.find(provider => provider.id === agent.settings?.provider)?.configured);
  }
  let progressSignature = "";
  function renderTaskProgress() {
    const jobs = agent?.jobs ?? [];
    const current = jobs.find(job => job.id === agent?.taskId && job.tabId === selected?.id && !job.needsRebind);
    const continued = new Set(jobs.map(job => job.resumedFrom).filter(Boolean));
    const recovery = jobs.filter(job => !job.parentTaskId && !job.resumedAs && !continued.has(job.id) &&
      (["interrupted", "failed", "paused", "waiting-for-tab"].includes(job.status) || job.scheduleNeedsReview ||
        job.needsRebind && ["queued", "scheduled", "waiting-for-tab"].includes(job.status)) &&
      !job.executing).sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt));
    const missed = recovery.filter(job => job.pendingSchedule && job.notBefore <= Date.now()).map(job => job.id);
    const signature = JSON.stringify([current, current && taskDetail(current), recovery, missed, reviewFocusId, connected, selected?.id, selected?.title, selected?.enabled, agent?.historyAvailable, providerReady()]);
    if (signature !== progressSignature) {
      progressSignature = signature;
      const overview = $("task-overview");
      overview.replaceChildren();
      overview.hidden = !current || current.status === "completed" || recovery.includes(current) || Boolean(current.resumedAs);
      if (!overview.hidden) {
        overview.append(taskText("h3", connected ? taskStatuses[current.status] || current.status : "Connection lost"),
          taskText("strong", current.prompt.split("\n")[0]),
          taskText("p", connected ? taskDetail(current) : "Waiting for TabPilot to reconnect. Review any interrupted task before continuing."));
        const source = jobs.find(job => job.id === current.resumedFrom);
        if (source?.runId && connected && agent.historyAvailable) {
          const previous = taskTraceButton(source);
          previous.textContent = "View previous trace";
          overview.append(previous);
        }
      }
      renderRecovery(recovery, new Set(missed));
      $("empty-state").hidden = Boolean(agent?.events?.length || !overview.hidden);
    }
    renderSpecialists(current, recovery.includes(current));
  }
  function renderRecovery(jobs, missed) {
    const section = $("task-recovery");
    section.replaceChildren();
    section.classList.toggle("specialist-progress", jobs.length > 0);
    if (!jobs.length) {
      section.append(taskText("p", connected ? "No tasks need review." : "Connect to TabPilot to see tasks that need review.", "help"));
      return;
    }
    for (const job of [...jobs].sort((a, b) => Number(b.id === reviewFocusId) - Number(a.id === reviewFocusId))) {
      const row = document.createElement("article");
      const reason = {
        "connection-lost": "The browser connection dropped during this task.",
        "runtime-restarted": "TabPilot restarted while this task was unfinished.",
      }[job.interruption] || {
        interrupted: "This task was interrupted before completion.",
        failed: "This task stopped after an error.",
        paused: "This task paused before completion.",
      }[job.status] || "The original browser session ended. Choose where to run this task.";
      row.append(taskText("strong", job.prompt.split("\n")[0]), taskText("p", reason));
      if (job.summary) row.append(taskText("p", job.summary));
      if (job.tabTitle) row.append(taskText("p", `Original tab · ${job.tabTitle}`));
      if (job.pendingSchedule) {
        const timing = new Date(job.notBefore).toLocaleString([], { dateStyle: "short", timeStyle: "short" });
        row.append(taskText("p", `${missed.has(job.id) ? "Missed start" : "Scheduled start"} · ${timing}${job.repeatEveryMs ? ` · Every ${job.repeatEveryMs / 60000} minutes` : ""}`));
      }
      if (job.lastStep) {
        const label = labels[job.lastStep.tool] || job.lastStep.tool;
        row.append(taskText("p", `Last recorded step: ${label}. ${job.lastStep.phase === "complete" ? "The browser reported that the step finished." : "Its outcome may need to be verified."}`));
      }
      if (job.runId && connected && agent.historyAvailable) row.append(taskTraceButton(job));
      const target = selected?.id;
      row.append(taskText("p", !connected ? "Reconnect to continue." : !providerReady() ? "Configure your model provider in Settings to continue." : selected?.enabled
        ? `TabPilot will check ${selected.title || host(selected.url)} before taking action.`
        : "Choose a tab with access enabled."));
      const guidanceLabel = taskText("label", "Updated instructions (optional)");
      const guidance = document.createElement("textarea");
      guidance.rows = 2;
      guidance.maxLength = 12000;
      guidance.value = recoveryDrafts.get(job.id) || "";
      guidance.addEventListener("input", () => recoveryDrafts.set(job.id, guidance.value));
      guidanceLabel.append(guidance);
      row.append(guidanceLabel);
      const options = job.pendingSchedule ? [
        ...(missed.has(job.id) ? [["skip", "Skip missed run"]] : [["keep", "Rebind and keep schedule"]]),
        ["run-now", "Run now"],
      ] : [["keep", "Continue on selected tab"]];
      const actions = document.createElement("div");
      actions.className = "task-actions";
      for (const [scheduleAction, title] of options) {
        const runsNow = !job.pendingSchedule || scheduleAction === "run-now";
        const button = taskText("button", title);
        button.type = "button";
        button.className = "secondary";
        const canSkipWithoutTab = scheduleAction === "skip" && !job.repeatEveryMs;
        const canSubmit = () => connected && (canSkipWithoutTab || selected?.enabled && selected.id === target) && (!runsNow || providerReady());
        button.disabled = !canSubmit();
        button.addEventListener("click", async () => {
          if (!canSubmit() || actions.querySelector("[data-submitting]")) return;
          button.dataset.submitting = "true";
          button.disabled = true;
          try {
            const updated = guidance.value.trim();
            await command("task-resume", { taskId: job.id, ...(target !== undefined ? { tabId: target } : {}),
              ...(job.pendingSchedule ? { scheduleAction } : {}), ...(updated ? { guidance: updated } : {}) });
            recoveryDrafts.delete(job.id);
            reviewFocusId = undefined;
            showWorkspaceView(runsNow ? "agent" : "tasks");
          } catch (error) { notice(error.message); }
          finally { delete button.dataset.submitting; button.disabled = !canSubmit(); }
        });
        actions.append(button);
      }
      row.append(actions);
      section.append(row);
    }
  }
  let renderedSpecialists = "";
  function renderSpecialists(current, needsReview) {
    const section = $("specialist-progress");
    const workers = agent?.taskId && current?.status !== "completed" && !needsReview
      ? (agent.jobs ?? []).filter(job => job.parentTaskId === agent.taskId && !job.needsRebind) : [];
    const signature = JSON.stringify(workers.map(worker => [worker, taskDetail(worker), connected, agent.historyAvailable]));
    if (signature === renderedSpecialists) return;
    renderedSpecialists = signature;
    const open = new Set([...section.querySelectorAll("details[open]")].map(row => row.dataset.taskId));
    section.replaceChildren();
    section.hidden = !workers.length;
    if (!workers.length) return;
    const heading = document.createElement("h3");
    heading.textContent = "Research specialists";
    section.append(heading);
    for (const worker of workers) {
      const row = document.createElement("details");
      row.dataset.taskId = worker.id;
      row.open = open.has(worker.id);
      const title = document.createElement("summary");
      title.textContent = `${taskStatuses[worker.status] ?? worker.status} · ${worker.prompt.slice(0, 100)}`;
      const progress = document.createElement("p");
      progress.textContent = taskDetail(worker);
      row.append(title, progress);
      if (worker.runId && connected && agent.historyAvailable) row.append(taskTraceButton(worker));
      section.append(row);
    }
  }
  function renderMessages() {
    const events = viewMatches(agent) ? agent?.events || [] : [];
    const signature = events.map((e) => e.id).join();
    if (signature !== rendered) {
      const main = $("conversation");
      const atEnd =
        main.scrollHeight - main.scrollTop - main.clientHeight < 100;
      $("messages").replaceChildren();
      const runningTools = new Map();
      for (const event of events) {
        if (event.kind === "tool") {
          const key = event.activityId || event.callId || event.tool;
          if (event.phase !== "running" && runningTools.has(key)) {
            fillActivityRow(runningTools.get(key), event);
            runningTools.delete(key);
            continue;
          }
          const row = document.createElement("div");
          fillActivityRow(row, event);
          $("messages").append(row);
          if (event.phase === "running") runningTools.set(key, row);
        } else {
          const row = document.createElement("div");
          row.className = `message ${event.kind}`;
          if (event.kind === "assistant") renderReply(row, event.text);
          else row.textContent = event.text;
          $("messages").append(row);
        }
      }
      rendered = signature;
      $("empty-state").hidden = Boolean(events.length || !$("task-overview").hidden);
      if (atEnd || events.at(-1)?.kind === "user")
        main.scrollTop = main.scrollHeight;
    }
    const shot = viewMatches(agent) ? agent?.screenshot : null;
    const next =
      shot && /^image\/(jpeg|png)$/.test(shot.mimeType)
        ? `data:${shot.mimeType};base64,${shot.data}`
        : "";
    if (next !== screenshotData) {
      screenshotData = next;
      $("observation").hidden = !next;
      $("screenshot").src = next;
      $("observation-time").textContent = new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });
    }
  }
  function receive(state) {
    scopedTaskView = Boolean(state.scopedTaskView);
    if (!viewMatches(state)) {
      if (state.executionMode) executionMode = state.executionMode;
      acceptRuntime(state.runtime);
      renderAttention(state.requests);
      queueViewRefresh();
      return;
    }
    if (
      agent &&
      state.sessionId === agent.sessionId &&
      state.revision < agent.revision
    )
      return;
    agent = state;
    if (state.executionMode) executionMode = state.executionMode;
    acceptRuntime(state.runtime);
    fillSettings();
    renderControls();
    renderMessages();
    renderAttention(state.requests);
    if (state.historyRevision !== historyRevision) {
      historyRevision = state.historyRevision;
      if (workspaceView === "history") refreshHistory();
    }
  }
  async function sync() {
    const state = await request("tabpilot:ui-state", { view: panelView() });
    connected = Boolean(state.connected);
    if(state.error) notice(state.error);
    if (state.executionMode) executionMode = state.executionMode;
    acceptRuntime(state.runtime);
    if (state.agent) receive(state.agent);
    else {
      if (connected) agent = null;
      renderAttention([]);
      renderControls();
    }
  }
  function queueViewRefresh() {
    refreshRequested = true;
    if (viewRefresh || refreshingView) return;
    viewRefresh = setTimeout(async () => {
      viewRefresh = undefined;
      refreshingView = true;
      refreshRequested = false;
      try { await sync(); } catch {}
      finally {
        refreshingView = false;
        if (refreshRequested) queueViewRefresh();
      }
    }, 60);
  }
  async function toggleAccess() {
    if (!selected || accessBusy) return;
    accessBusy = true;
    renderControls();
    try {
      const response = await request("tabpilot:access", {
        tabId: selected.id,
        enabled: !selected.enabled,
      });
      selected.enabled = response.enabled;
      notice("");
    } catch (error) {
      notice(error.message);
    } finally {
      accessBusy = false;
      renderControls();
    }
  }
  $("settings-button").addEventListener("click", () =>
    showSettings($("settings-view").hidden),
  );
  $("open-workspace").addEventListener("click", async () => {
    $("layout-menu").hidden = !$("layout-menu").hidden;
  });
  $("open-window").addEventListener("click", async () => {
    try {
      const query = new URLSearchParams();
      if (selected?.windowId !== undefined)
        query.set("window", String(selected.windowId));
      if (selected?.id !== undefined) query.set("tab", String(selected.id));
      const url = chrome.runtime.getURL(`sidepanel.html?${query}`);
      try {
        if (!chrome.windows?.create) throw new Error("Window UI unavailable");
        await chrome.windows.create({
          url,
          type: "popup",
          width: 440,
          height: 880,
          ...(incognitoWindow ? { incognito: true } : {}),
        });
      } catch {
        query.set("layout", "tab");
        await chrome.tabs.create({
          url: chrome.runtime.getURL(`sidepanel.html?${query}`),
          active: true,
          ...(incognitoWindow && Number.isInteger(contextWindowId) ? { windowId: contextWindowId } : {}),
        });
      }
    } catch (error) {
      notice(error.message);
    }
  });
  async function openSidePanel() {
    try {
      if (!chrome.sidePanel?.open || selected?.windowId === undefined)
        throw new Error(
          "This browser cannot open Chrome side panels. Use desktop Chrome to keep TabPilot beside the page.",
        );
      await chrome.sidePanel.open({ windowId: selected.windowId });
      notice(
        "Side panel requested. If your browser reports it is unsupported, use TabPilot in desktop Chrome.",
        true,
      );
    } catch (error) {
      notice(error.message);
    }
  }
  $("open-side-panel").addEventListener("click", openSidePanel);
  $("open-side-panel-top").addEventListener("click", openSidePanel);
  $("model-label").addEventListener("click", () => showSettings(true));
  $("back").addEventListener("click", () => showSettings(false));
  $("refresh-tabs").addEventListener("click", () =>
    refreshTabs().catch((e) => notice(e.message)),
  );
  $("target-tab").addEventListener("change", async () => {
    selected = tabs.find((t) => t.id === Number($("target-tab").value));
    pinnedTaskId = undefined;
    if (scopedTaskView) {
      renderMessages();
      renderControls();
    }
    if (connected && agent?.jobs && selected) {
      try { await command("select-tab", { tabId: selected.id }); }
      catch (error) { notice(error.message); }
    }
    renderControls();
    if (workspaceView === "history") {
      resetHistory();
      refreshHistory();
    }
  });
  for (const id of ["access-toggle"])
    $(id).addEventListener("click", toggleAccess);
  $("pair-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("connect").disabled = true;
    try {
      await request("tabpilot:connect", {
        token: $("pair-token").value.trim(),
      });
      $("pair-token").value = "";
      await sync();
      // Ask explicitly too: compatible older bridges have no unsolicited state.
      await command("state");
      notice("Bridge connected.", true);
    } catch (error) {
      notice(error.message);
    } finally {
      $("connect").disabled = false;
    }
  });
  $("disconnect").addEventListener("click", async () => {
    try {
      await request("tabpilot:disconnect");
      connected = false;
      agent = null;
      renderAttention([]);
      renderControls();
      notice("Bridge disconnected. Any active run is stopping.");
    } catch (error) {
      notice(error.message);
    }
  });
  $("execution-mode").addEventListener("change", () => {
    executionModeDirty = true;
    resetModelTest();
    renderModelControls();
  });
  $("apply-execution-mode").addEventListener("click", async () => {
    $("apply-execution-mode").disabled = true;
    try {
      const next = $("execution-mode").value;
      const result = await command("runtime-configure", { executionMode: next });
      executionMode = next;
      executionModeDirty = false;
      settingsDirty = false;
      clearCredentialInputs();
      acceptRuntime(result.runtime || result.state?.runtime || { executionMode: next });
      await sync();
      await refreshRuntimeSettings();
      notice(next === "extension" ? "The agent now runs in this extension." : "Developer server mode selected. Start and pair your local server below.", true);
    } catch (error) { notice(error.message); }
    finally { renderControls(); }
  });
  $("settings-form").addEventListener("input", (event) => {
    settingsDirty = true;
    if (["model", "provider-key", "clear-provider-key", "compatible-base-url"].includes(event.target.id)) {
      resetModelTest();
      renderModelControls();
    }
  });
  for (const button of metaModels) {
    button.addEventListener("click", () => {
      $("model").value = button.dataset.model;
      $("model").dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  }
  $("test-model").addEventListener("click", testModel);
  $("download-directory").addEventListener("input", () => { settingsDirty = true; });
  $("provider").addEventListener("change", () => {
    settingsDirty = true;
    resetModelTest();
    $("model").value = defaults[$("provider").value] || "";
    $("provider-key").value = "";
    credentialEdits.delete("provider-key");
    $("clear-provider-key").checked = false;
    providerHelp();
  });
  $("settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      if (executionMode === "extension") {
        const credentials = {};
        const key = $("provider-key").value.trim();
        if (key) credentials[providerKeys[$("provider").value]] = key;
        for (const [id, name] of Object.entries(credentialInputs)) {
          const value = $(id).value.trim();
          if (value) credentials[name] = value;
        }
        if ($("provider").value === "openai-compatible")
          credentials.COMPATIBLE_BASE_URL = await requestCompatibleEndpoint(Boolean(key) || $("clear-provider-key").checked);
        const clearCredentials = [];
        if ($("clear-provider-key").checked) clearCredentials.push(providerKeys[$("provider").value]);
        if ($("clear-telegram").checked) clearCredentials.push("TELEGRAM_BOT_TOKEN", "TABPILOT_TELEGRAM_CHAT_ID");
        if ($("clear-email").checked) clearCredentials.push("RESEND_API_KEY", "TABPILOT_EMAIL_FROM", "TABPILOT_EMAIL_TO");
        const result = await command("runtime-configure", { credentials, clearCredentials, rememberCredentials: $("remember-credentials").checked });
        clearCredentialInputs();
        acceptRuntime(result.runtime || result.state?.runtime);
      }
      await command("settings", {
        provider: $("provider").value,
        model: $("model").value.trim(),
        maxTurns: Number($("max-turns").value),
        timeoutMs: Number($("timeout").value),
        ...(scopedTaskView ? { maxTaskTurns: Number($("max-task-turns").value), maxTaskActiveMs: Number($("task-timeout").value) * 60000,
          historyRetentionDays: Number($("history-retention").value) } : {}),
        approvalMode: $("approval-mode").value,
        soundAlerts: $("sound-alerts").checked,
        ...(executionMode === "bridge" && $("download-directory").value.trim() ? { downloadDirectory: $("download-directory").value.trim() } : {}),
      });
      settingsDirty = false;
      fillSettings();
      notice("Settings saved for all tabs and conversations.", true);
    } catch (error) {
      notice(error.message);
    }
  });
  $("task-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const prompt = $("task").value.trim();
    if (!prompt || busy || $("send").disabled) return;
    busy = true;
    renderControls();
    try {
      await globalThis.tabPilotAttentionTone?.({ unlockOnly: true });
      notice("");
      if (active())
        await command("steer", { runId: agent.runId, text: prompt });
      else {
        pinnedTaskId = undefined;
        await command("start", {
          prompt,
          tabId: selected.id,
          mode,
          tabTitle: selected.title,
        });
      }
      $("task").value = "";
      $("task").focus();
    } catch (error) {
      notice(error.message);
    } finally {
      busy = false;
      renderControls();
    }
  });
  $("task").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $("task-form").requestSubmit();
    }
  });
  for (const button of document.querySelectorAll("[data-prompt]"))
    button.addEventListener("click", () => {
      $("task").value = button.dataset.prompt;
      $("task").focus();
    });
  $("pause").addEventListener("click", async () => {
    try {
      await command(
        ["paused", "pausing"].includes(agent.status) ? "resume" : "pause",
        { runId: agent.runId },
      );
    } catch (error) {
      notice(error.message);
    }
  });
  $("stop").addEventListener("click", async () => {
    try {
      await command("stop", { runId: agent.runId });
    } catch (error) {
      notice(error.message);
    }
  });
  $("check-telegram").addEventListener("click", async () => {
    $("check-telegram").disabled = true;
    try {
      if(chrome.permissions?.request && !await chrome.permissions.request({origins:["https://api.telegram.org/*"]}))throw new Error("Telegram access was not granted. No alert was sent.");
      notice("Checking Telegram connection without sending an alert…");
      const {check} = await command("notification-check");
      notice(check.ok ? check.message : check.error, check.ok);
    } catch(error){notice(error.message);}
    finally{$("check-telegram").disabled=false;}
  });
  $("test-telegram").addEventListener("click", async () => {
    $("test-telegram").disabled = true;
    try {
      if(chrome.permissions?.request) {
        const granted = await chrome.permissions.request({origins:["https://api.telegram.org/*"]});
        if(!granted)throw new Error("Telegram access was not granted. No test message was sent.");
      }
      const result = await command("notification-test", { channel: "telegram" });
      const accepted = result.notification?.accepted === true;
      notice(accepted ? "Telegram accepted the test alert. Check the saved chat or channel." : result.notification?.results?.[0]?.error || result.notification?.error || "The Telegram test failed. Check Settings.", accepted);
    } catch (error) { notice(error.message); }
    finally { $("test-telegram").disabled = false; }
  });
  $("test-alert").addEventListener("click", async () => {
    try {
      await globalThis.tabPilotAttentionTone?.({ unlockOnly: true });
      const response = await request("tabpilot:test-alert");
      const played =
        response.played || (await globalThis.tabPilotAttentionTone?.());
      notice(
        played
          ? "Attention sound played."
          : "Audio is unavailable in this browser. Waiting tasks still appear in the workspace.",
        !!played,
      );
    } catch (error) {
      notice(error.message);
    }
  });
  $("new-chat").addEventListener("click", async () => {
    try {
      await command("clear");
      notice("");
      $("task").focus();
    } catch (error) {
      notice(error.message);
    }
  });
  $("agent-tab").addEventListener("click", () => showWorkspaceView("agent"));
  $("tasks-tab").addEventListener("click", () => showWorkspaceView("tasks"));
  $("workflows-tab").addEventListener("click", () => showWorkspaceView("workflows"));
  $("data-tab").addEventListener("click", () => showWorkspaceView("data"));
  $("data-workflow").addEventListener("click", () => {
    showWorkspaceView("workflows");
    workflows?.collectPages($("extract-fields").value.trim());
  });
  $("history-tab").addEventListener("click", () => {
    if (historyWorker) resetHistory();
    showWorkspaceView("history");
  });
  $("history-runs-tab").addEventListener("click", () => {
    resetHistory();
    showHistorySection("runs");
    refreshHistory();
  });
  $("history-review-tab").addEventListener("click", () => {
    reviewFocusId = undefined;
    resetHistory();
    showHistorySection("review");
  });
  $("refresh-history").addEventListener("click", () => refreshHistory());
  $("history-more").addEventListener("click", () => refreshHistory(true));
  $("history-delete").addEventListener("click", () => {
    historyDeletion = historyDeleteTarget();
    renderHistoryDelete();
    $("history-delete-cancel").focus();
  });
  $("history-delete-cancel").addEventListener("click", () => {
    historyDeletion = undefined;
    renderHistoryDelete();
    $("history-delete").focus();
  });
  $("history-delete-save").addEventListener("click", async () => {
    const target = historyDeletion;
    if (!target || JSON.stringify(target) !== JSON.stringify(historyDeleteTarget())) return;
    const button = $("history-delete-save");
    button.disabled = true;
    try {
      await command("history-delete", target);
      if (historyDeletion !== target) return;
      historyDeletion = undefined;
      $("history-back").click();
      notice("Run and its screenshots deleted.", true);
    } catch (error) { notice(error.message); }
    finally { button.disabled = false; renderHistoryDelete(); }
  });
  $("history-back").addEventListener("click", () => {
    if (historyParent) {
      historyRun = historyParent.run;
      historyWorker = historyParent.job;
      historyParent = null;
      historyNext = null;
      $("history-content").replaceChildren();
      refreshHistory();
      return;
    }
    if (historyWorker) {
      const origin = historyOrigin;
      resetHistory();
      if (origin?.view === "history") showHistorySection(origin.section);
      showWorkspaceView(origin?.view ?? "agent");
      return;
    }
    historyRun = null;
    historyNext = null;
    refreshHistory();
  });
  $("expand-image").addEventListener("click", () => {
    $("large-screenshot").src = screenshotData;
    $("image-dialog").showModal();
  });
  $("close-image").addEventListener("click", () => $("image-dialog").close());
  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === "tabpilot:attention-alert") {
      if (!message.played && agent?.settings.soundAlerts !== false)
        void globalThis.tabPilotAttentionTone?.();
      return;
    }
    if (message.type === "tabpilot:history-event") {
      if (agent) agent.historyRevision = message.revision;
      historyRevision = message.revision;
      if (workspaceView === "history") refreshHistory();
      return;
    }
    if (message.type === "tabpilot:agent-event") {
      connected = true;
      receive(message.state);
    }
  });
  chrome.tabs.onActivated.addListener((info) => {
    void (async () => {
      await resolveContextWindow();
      if (Number.isInteger(contextWindowId) && info?.windowId !== contextWindowId) return;
      if (!Number.isInteger(contextWindowId)) {
        const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (current?.windowId !== info?.windowId) return;
      }
      await refreshTabs(agent?.jobs ? true : !active(), info?.tabId);
    })().catch((error) => notice(error.message));
  });
  chrome.tabs.onUpdated.addListener((_id, change) => {
    if (change.status === "complete" || change.title)
      refreshTabs().catch(() => {});
  });
  chrome.tabs.onRemoved.addListener(() => refreshTabs().catch(() => {}));
  chrome.storage.onChanged.addListener((_changes, area) => {
    if (area === "local" && _changes.tabPilotHighlights) {
      ++highlightRevision;
      showHighlights(_changes.tabPilotHighlights.newValue);
    }
    if (area === "session" || (area === "local" && _changes.tabAccessRevocations)) refreshTabs().catch(() => {});
  });
  // Recover state when reopening the workspace; the selected runtime owns the run.
  const poll = setInterval(
    () =>
      sync().catch(() => {
        connected = false;
        renderControls();
      }),
    2000,
  );
  window.addEventListener("unload", () => { clearInterval(poll); clearTimeout(viewRefresh); });
  if (params.get("layout") === "tab")
    notice(
      "This browser opened a workspace tab. Desktop Chrome also supports keeping TabPilot beside the page.",
    );
  (async () => {
    await resolveContextWindow();
    await Promise.all([sync(), refreshTabs(true)]);
  })().catch((error) => notice(error.message));
})();
