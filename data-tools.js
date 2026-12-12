// Panel-only previews. A data request is always tied to explicitly selected live pages.
globalThis.TabPilotDataTools = ({ request, getContext, showData }) => {
    const $ = id => document.getElementById(id);
    const selectedPages = new Map();
    let signature, runtime, started = false, busy = false, generation = 0, pending, extracted;
    const page = tab => ({ tabId: tab.id, url: tab.url });
    const message = (text, error = false) => {
        $("data-status").textContent = text;
        $("data-status").dataset.error = String(error);
    };
    const sheets = TabPilotSpreadsheet.mount($("sheet-panel"), {
        async capture() {
            const tab = getContext().selected;
            if (!tab?.enabled) throw new Error("Choose an enabled web tab first.");
            const { data } = await request("tabpilot:read-pages", { kind: "table", pages: [page(tab)] });
            return data;
        },
        onChange(active) {
            if (!active) {
                extracted = null;
                $("extract-append").hidden = true;
                cancel();
                message("");
            }
            $("sheet-heading").textContent = active ? "Table preview" : "Extract a table";
        }
    });

    function cancel() {
        pending = null;
        $("data-replace").hidden = true;
    }
    function replace(operation, canAppend = false) {
        cancel();
        if (!sheets.hasData()) return operation();
        pending = operation;
        $("data-append-results").hidden = !canAppend;
        $("data-replace").querySelector("p").textContent = canAppend
            ? "These columns match. Add the rows to your table or replace the preview."
            : "Replace your current table? Download it first to keep a copy.";
        $("data-replace").hidden = false;
        $("data-replace-cancel").focus();
    }
    $("data-replace-cancel").addEventListener("click", cancel);
    $("data-append-results").addEventListener("click", () => {
        const operation = pending;
        cancel();
        operation?.(true);
    });
    $("data-replace-confirm").addEventListener("click", () => {
        const operation = pending;
        cancel();
        operation?.();
    });
    function reveal() {
        $("extract-append").hidden = !extracted;
        $("sheet-heading").focus();
        $("sheet-heading").scrollIntoView?.({ block: "start" });
    }
    function updateTabs(tabs, selected) {
        const next = JSON.stringify(tabs.map(tab => [tab.id, tab.url, tab.title, tab.enabled]));
        if (next === signature) return;
        signature = next;
        cancel();
        for (const [id, url] of selectedPages) {
            if (!tabs.some(tab => tab.id === id && tab.url === url && tab.enabled)) selectedPages.delete(id);
        }
        if (!started && selected?.enabled) {
            selectedPages.set(selected.id, selected.url);
            started = true;
        }
        $("data-tabs").replaceChildren();
        for (const tab of tabs) {
            const label = document.createElement("label"), box = document.createElement("input");
            box.type = "checkbox";
            box.disabled = !tab.enabled;
            box.checked = selectedPages.has(tab.id);
            box.addEventListener("change", () => {
                cancel();
                if (box.checked && selectedPages.size >= 6) {
                    box.checked = false;
                    return message("Choose up to six tabs.", true);
                }
                if (box.checked) selectedPages.set(tab.id, tab.url);
                else selectedPages.delete(tab.id);
                message("");
            });
            const info = document.createElement("span"), title = document.createElement("strong"), site = document.createElement("small");
            title.textContent = tab.title || "Web tab";
            site.textContent = new URL(tab.url).host + (tab.enabled ? "" : " · Access disabled");
            info.append(title, site);
            label.append(box, info);
            $("data-tabs").append(label);
        }
        if (!tabs.length) $("data-tabs").textContent = "Open two web tabs to compare them.";
    }
    function sync(open) {
        const { tabs, selected, settings, executionMode, ready, connected } = getContext();
        if (executionMode !== runtime) {
            runtime = executionMode;
            ++generation;
            sheets.clear();
            selectedPages.clear();
            signature = undefined;
            started = false;
            $("extract-fields").value = $("compare-fields").value = "";
        }
        if (!open) return;
        updateTabs(tabs, selected);
        const hint = connected && ready
            ? "Sends selected page titles and visible text excerpts to " + settings.model + ". Provider charges may apply. Check AI results before using them."
            : "Connect and configure your model in Settings to use AI.";
        for (const el of document.querySelectorAll(".data-model")) el.textContent = hint;
        const ai = $("data-use-ai").checked;
        $("compare-options").hidden = !ai;
        $("compare-start").textContent = ai ? "Compare with AI" : "Compare locally";
        $("compare-start").disabled = busy || (ai && (!ready || !connected));
        $("extract-start").disabled = $("extract-append").disabled = busy || !ready || !connected || !selected?.enabled;
    }
    function columns(id) {
        const fields = $(id).value.split(",").map(value => value.trim());
        if (fields.length > 8 || fields.some(name => !name || name.length > 60) ||
            new Set(fields.map(name => name.toLowerCase())).size !== fields.length)
            throw new Error("Enter 1–8 distinct column names separated by commas, up to 60 characters each.");
        return fields;
    }
    function start(kind, append = false) {
        if (busy) return;
        cancel();
        const comparing = kind === "comparison";
        const ai = !comparing || $("data-use-ai").checked;
        const { selected, settings, executionMode, sessionId } = getContext();
        const pages = comparing ? [...selectedPages].map(([tabId, url]) => ({ tabId, url })) : selected?.enabled ? [page(selected)] : [];
        if (comparing && pages.length < 2) return message("Choose at least two enabled tabs.", true);
        if (!pages.length) return message("Select an enabled web tab.", true);
        let analysis;
        if (ai) {
            try {
                const fields = columns(comparing ? "compare-fields" : "extract-fields");
                if (append && JSON.stringify(fields) !== JSON.stringify(extracted))
                    throw new Error("Use the original columns in the same order to add more rows.");
                analysis = { fields, executionMode, sessionId, provider: settings.provider, model: settings.model };
            } catch (error) { return message(error.message, true); }
        }
        const execute = async () => {
            if (busy) return;
            const context = getContext();
            if (!comparing && context.selected?.id !== selected.id)
                return message("The selected tab changed. Review it and try again.", true);
            const current = generation;
            busy = true;
            $("sheet-panel").inert = true;
            $("data-tools").inert = true;
            sync(true);
            message(ai ? "Reading selected pages and preparing the AI table…" : "Comparing tabs locally…");
            try {
                const { sheet } = await request("tabpilot:read-pages", { kind, pages, ...(analysis ? { analysis } : {}) });
                if (current !== generation) return;
                if (append) sheets.append(sheet);
                else sheets.open({ ...sheet, comparison: comparing, allowAppend: false });
                extracted = comparing ? null : analysis.fields;
                message(ai ? "AI results are ready. Verify the values against the source pages." : "Local comparison ready. Prices are text matches.");
                reveal();
            } catch (error) {
                if (current === generation) message(error.message, true);
            } finally {
                busy = false;
                $("sheet-panel").inert = false;
                $("data-tools").inert = false;
                sync(true);
            }
        };
        if (append) void execute();
        else replace(execute);
    }
    $("compare-start").addEventListener("click", () => start("comparison"));
    $("extract-start").addEventListener("click", () => start("extraction"));
    $("extract-append").addEventListener("click", () => start("extraction", true));
    $("data-use-ai").addEventListener("change", () => { cancel(); sync(true); });
    for (const id of ["compare-fields", "extract-fields"]) $(id).addEventListener("input", cancel);

    function addExports(container) {
        for (const wrapper of container.querySelectorAll(".reply-table")) {
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = "Preview and export";
            button.className = "open-sheet";
            button.addEventListener("click", () => {
                showData();
                if (busy) return message("Wait for the current analysis to finish.", true);
                const cells = row => Array.from(row.cells, cell => {
                    const clone = cell.cloneNode(true);
                    for (const link of clone.querySelectorAll("a[href]")) {
                        if (link.textContent !== link.href) link.append(" (" + link.href + ")");
                    }
                    return clone.textContent.trim();
                });
                const [head, ...rows] = wrapper.querySelector("table").rows;
                const sheet = { name: "Agent results", headers: cells(head), rows: rows.map(cells), allowAppend: false };
                replace(append => {
                    try {
                        if (append) sheets.append(sheet);
                        else sheets.open(sheet);
                        extracted = null;
                        message("Previewing the agent’s table. Review the values before exporting.");
                        reveal();
                    } catch (error) { message(error.message, true); }
                }, sheets.canAppend(sheet));
            });
            wrapper.after(button);
        }
    }
    return { sync, addExports };
};
