// A workflow is a local instruction template, never a recording of browser actions.
(() => {
    const collect = { name: "Collect across pages", prompt: "Collect {{fields}} from listings on the selected page and follow pagination for up to {{pages}} pages total. Use only a clear next-page control for these listings. Stop if pagination ends or repeats. Return a Markdown table with source links and duplicate rows removed. State which pages were checked and any missing items.", allowResearch: false };
    const starters = [
        { name: "Brief this page", prompt: "Summarize this page for {{audience}} in five bullets. Highlight open questions and cite the page." },
        { name: "Compare products", prompt: "Find the {{product}} options on this page. Return a Markdown table with names, prices, availability and product links. Flag missing details and do not purchase anything." },
        collect,
        { name: "Review deadlines", prompt: "Read this page and list upcoming deadlines and requirements in date order. Include supporting text and flag any missing dates." }
    ];
    const variable = /\{\{\s*([\p{L}\p{N}][\p{L}\p{N} _-]{0,59})\s*\}\}/gu;
    function names(prompt) {
        if (/\{\{|\}\}/.test(prompt.replace(variable, "")))
            throw new Error("Use {{name}} for each variable. Names can contain letters, numbers, spaces, underscores and hyphens.");
        const fields = [...new Set(Array.from(prompt.matchAll(variable), m => m[1].trim()))];
        if (fields.length > 20) throw new Error("Use up to 20 different variables.");
        return fields;
    }

    globalThis.TabPilotWorkflows = ({ getContext, run, schedule }) => {
        const $ = id => document.getElementById("workflow-" + id);
        const area = chrome.storage.local;
        const memory = new Map();
        let key, temporary, editing, preview, fields, saving = false, running = false, loaded = false;
        let refreshId = 0;
        function status(message = "", error = false) {
            $("status").textContent = message;
            $("status").dataset.error = String(error);
        }
        function display(view, heading) {
            for (const id of ["editor", "preview", "library"]) $(id).hidden = view !== id;
            $("new").hidden = view !== "library";
            $("heading").textContent = heading;
            document.getElementById("workflows-view").scrollTop = 0;
            status();
        }
        function library() {
            editing = preview = undefined;
            $("fields").replaceChildren();
            $("instructions").textContent = $("name").value = $("prompt").value = "";
            display("library", "Workflows");
        }
        function edit(item = {}) {
            if (editing || saving || running) return status("Finish the current workflow first.", true);
            preview = undefined;
            editing = item;
            display("editor", item.id ? "Edit workflow" : "New workflow");
            $("name").value = item.name ?? "";
            $("prompt").value = item.prompt ?? "";
            $("stages").value = String(item.maxStages ?? 20);
            $("research").checked = item.allowResearch !== false;
            $("storage").textContent = temporary ? "Private workflows last only in this open panel." :
                "Saved in this browser for " + (getContext().executionMode === "bridge" ? "developer server mode." : "extension mode.");
            $("name").focus();
        }
        function use(item) {
            preview = item;
            display("preview", item.name);
            $("fields").replaceChildren();
            fields = new Map();
            for (const name of names(item.prompt)) {
                const label = document.createElement("label");
                const input = document.createElement("input");
                label.textContent = name;
                label.htmlFor = input.id = "workflow-field-" + fields.size;
                input.maxLength = 2000;
                input.autocomplete = "off";
                input.required = true;
                input.addEventListener("input", updatePreview);
                fields.set(name, input);
                $("fields").append(label, input);
            }
            updatePreview();
            (fields.values().next().value || $("heading")).focus();
        }
        function updatePreview() {
            if (!preview) return;
            const { selected, connected, ready } = getContext();
            const text = preview.prompt.replace(variable, (match, name) => fields.get(name.trim()).value.trim() || match);
            const missing = [...fields.values()].some(input => !input.value.trim());
            const invalid = missing || text.length > 12000;
            $("instructions").textContent = text;
            $("destination").textContent = [
                selected ? "Target · " + (selected.title || selected.url) : "Select a web tab.",
                (preview.maxStages ?? 20) + " stages max",
                preview.allowResearch === false ? "Specialists off" : "Specialists allowed",
                !connected ? "Connect the agent to run." : !ready ? "Configure a model in Settings." :
                    selected && !selected.enabled ? "Enable tab access to run." : "",
                missing ? "Fill in all variables." : invalid ? "Shorten the task to 12,000 characters." : ""
            ].filter(Boolean).join(" · ");
            $("run").disabled = running || invalid || !connected || !ready || !selected?.enabled;
            $("schedule").disabled = running || invalid || !selected;
            $("back").disabled = running;
        }
        function action(parent, title, fn) {
            const button = document.createElement("button");
            button.textContent = title;
            button.type = "button";
            button.addEventListener("click", fn);
            parent.append(button);
            return button;
        }
        function canRun() {
            const { selected, connected, ready } = getContext();
            return !running && connected && ready && selected?.enabled;
        }
        function row(item) {
            const card = document.createElement("article");
            card.className = "workflow-row";
            const heading = document.createElement("strong"), summary = document.createElement("p");
            heading.textContent = item.name;
            summary.className = "help workflow-summary";
            summary.textContent = item.prompt;
            const actions = document.createElement("div");
            actions.className = "task-actions";
            const quick = Boolean(item.id) && !item.prompt.includes("{{");
            action(actions, quick ? "Review" : "Use", () => use(item));
            if (quick) {
                const launch = action(actions, "Run now", () => {
                    if (!canRun()) return;
                    use(item);
                    $("run").click();
                });
                launch.className = "workflow-quick";
                launch.disabled = !canRun();
            }
            action(actions, item.id ? "Edit" : "Customize", () => edit(item));
            if (item.id) action(actions, "Delete", () => {
                actions.replaceChildren();
                action(actions, "Confirm delete", () => void change(item));
                action(actions, "Cancel", () => card.replaceWith(row(item)));
            });
            card.append(heading, summary, actions);
            return card;
        }
        async function read(storageKey, ephemeral) {
            const data = ephemeral ? memory.get(storageKey) : (await area.get(storageKey))[storageKey];
            if (data === undefined) return [];
            if (!Array.isArray(data) || !data.every(item => item?.id && item.version && typeof item.name === "string" &&
                typeof item.prompt === "string" && item.prompt.length <= 12000)) throw new Error("Cannot read the saved workflow library.");
            return data;
        }
        async function refresh() {
            const current = ++refreshId;
            try {
                const items = await read(key, temporary);
                if (current !== refreshId) return;
                $("saved").replaceChildren(...items.map(row));
                if (!items.length) $("saved").textContent = "Create a workflow or save one from a completed task.";
                $("saved").classList.toggle("help", !items.length);
            } catch (error) {
                if (current === refreshId) status(error.message, true);
            }
        }
        async function change(previous, next) {
            if (saving) return;
            const current = key, ephemeral = temporary;
            const write = async () => {
                const items = await read(current, ephemeral);
                if (previous.id && !items.some(item => item.id === previous.id && item.version === previous.version))
                    throw new Error("This workflow changed in another panel. Reopen it before editing.");
                const updated = items.filter(item => item.id !== previous.id);
                if (next) updated.unshift(next);
                if (ephemeral) memory.set(current, updated);
                else await area.set({ [current]: updated });
            };
            saving = true;
            $("save").disabled = $("cancel").disabled = true;
            try {
                // Serialize edits across concurrently open Chrome panels.
                if (!ephemeral && globalThis.navigator?.locks) await navigator.locks.request(current, write);
                else await write();
                if (key !== current) return;
                library();
                status(next ? "Workflow saved." : "Workflow deleted. Existing schedules are unchanged.");
                await refresh();
            } catch (error) {
                if (key === current) status(error.message, true);
            } finally {
                saving = false;
                $("save").disabled = $("cancel").disabled = false;
            }
        }
        $("editor").addEventListener("submit", event => {
            event.preventDefault();
            if (!editing) return;
            const name = $("name").value.trim(), prompt = $("prompt").value.trim(), maxStages = Number($("stages").value);
            if (!name || !prompt || name.length > 80 || prompt.length > 12000) return status("Enter a name and instructions within the limits.", true);
            if (!Number.isInteger(maxStages) || maxStages < 1 || maxStages > 200) return status("Choose 1 to 200 stages.", true);
            try { names(prompt); } catch (error) { return status(error.message, true); }
            void change(editing, { id: editing.id ?? crypto.randomUUID(), version: crypto.randomUUID(),
                name, prompt, maxStages, allowResearch: $("research").checked });
        });
        function input() {
            return { prompt: $("instructions").textContent, maxStages: preview.maxStages ?? 20, allowResearch: preview.allowResearch !== false };
        }
        $("run").addEventListener("click", async () => {
            if (!preview || running) return;
            updatePreview();
            if ($("run").disabled) return;
            running = true;
            const current = key;
            updatePreview();
            try {
                await run(input());
                if (key === current) library();
            } catch (error) { if (key === current) status(error.message, true); }
            finally { running = false; updatePreview(); }
        });
        $("schedule").addEventListener("click", () => {
            if (!preview || $("schedule").disabled) return;
            try { schedule(input()); library(); } catch (error) { status(error.message, true); }
        });
        $("cancel").addEventListener("click", library);
        $("back").addEventListener("click", library);
        $("new").addEventListener("click", () => edit());
        $("templates").replaceChildren(...starters.map(row));
        function sync(open) {
            const { executionMode, incognito } = getContext();
            const nextKey = "tabPilotWorkflows." + executionMode + (incognito ? ".private" : "");
            if (key !== nextKey) {
                key = nextKey; temporary = incognito; loaded = false;
                ++refreshId;
                library();
                $("saved").replaceChildren();
            }
            if (open && !loaded) { loaded = true; void refresh(); }
            if (open) {
                updatePreview();
                const disabled = !canRun();
                for (const button of $("saved").querySelectorAll(".workflow-quick")) button.disabled = disabled;
            }
        }
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area === "local" && changes[key] && loaded && !temporary) void refresh();
        });
        return { sync, saveTask(job) {
            sync(true);
            edit({ prompt: job.prompt, maxStages: job.maxStages, allowResearch: job.allowResearch });
        }, collectPages(columns) {
            sync(true);
            if (editing || running) return status("Finish the current workflow first.", true);
            use(collect);
            fields.get("fields").value = columns;
            fields.get("pages").value = "3";
            updatePreview();
        } };
    };
})();
