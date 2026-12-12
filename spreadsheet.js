// The preview lives only in this panel. The page and the model supply data,
// never markup, formulas, file names or download destinations.
(() => {
    const limits = { rows: 5000, columns: 64, cells: 100000, characters: 4000000, cell: 8192 };
    function normalize({ name, headers, rows, truncated, allowAppend, comparison }) {
        if (!Array.isArray(headers) || !headers.length || headers.length > limits.columns ||
            !Array.isArray(rows) || !rows.length || rows.length > limits.rows || rows.length * headers.length > limits.cells)
            throw new Error("Choose a smaller table with 1–64 columns, 1–5,000 rows and up to 100,000 cells.");
        let length = 0;
        function cell(value) {
            if (value == null) return "";
            if (!(typeof value === "string" || Number.isFinite(value) || typeof value === "boolean"))
                throw new Error("Each cell needs a single text, number or true/false value.");
            const size = String(value).length;
            length += size;
            if (length > limits.characters || size > limits.cell)
                throw new Error("Use up to 8,192 characters per cell and 4 million characters per table.");
            return value;
        }
        const used = new Set();
        const unique = headers.map((header, i) => {
            const base = String(cell(header)).trim() || "Column " + (i + 1);
            let label = base, n = 2;
            while (used.has(label.toLowerCase())) label = base + " (" + n++ + ")";
            used.add(label.toLowerCase());
            return label;
        });
        return {
            name: typeof name === "string" && name.trim() ? name.trim().slice(0, 100) : "Results",
            headers: unique,
            rows: rows.map(row => {
                if (!Array.isArray(row) || row.length !== headers.length)
                    throw new Error("The number of cells in each row must match the column headings.");
                return row.map(cell);
            }),
            truncated: Boolean(truncated),
            allowAppend: allowAppend !== false,
            comparison: comparison === true
        };
    }

    function project(table, columns, deduplicate) {
        const headers = columns.map(i => table.headers[i]), rows = [], seen = new Set();
        for (const row of table.rows) {
            const values = columns.map(i => row[i]);
            if (deduplicate) {
                const key = JSON.stringify(values);
                if (seen.has(key)) continue;
                seen.add(key);
            }
            rows.push(values);
        }
        return { headers, rows };
    }

    function csvCell(value) {
        let text = String(value);
        // Keep formula-like data literal when a spreadsheet opens the CSV.
        if (typeof value === "string" && /^(?:[\t\r\n]|\s*[=+\-@＝＋－＠])/u.test(text)) text = "'" + text;
        return '"' + text.replaceAll('"', '""') + '"';
    }

    // XLSX is a ZIP of XML parts. Store the five small parts uncompressed so the
    // browser can build the workbook locally without any network/library setup.
    function zip(files) {
        const encoder = new TextEncoder();
        const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
            for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
            return n;
        });
        const u16 = n => [n & 255, (n >>> 8) & 255];
        const u32 = n => [...u16(n), ...u16(n >>> 16)];
        const chunks = [], directory = [];
        let offset = 0, directorySize = 0;
        for (const [path, content] of Object.entries(files)) {
            const name = encoder.encode(path), bytes = encoder.encode(content);
            let crc = 0xffffffff;
            for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
            const file = [...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(33), ...u32(~crc),
                ...u32(bytes.length), ...u32(bytes.length), ...u16(name.length), ...u16(0)];
            const header = new Uint8Array([...u32(0x04034b50), ...file, ...name]);
            const entry = new Uint8Array([...u32(0x02014b50), ...u16(20), ...file, ...u16(0), ...u16(0),
                ...u16(0), ...u32(0), ...u32(offset), ...name]);
            chunks.push(header, bytes);
            directory.push(entry);
            directorySize += entry.length;
            offset += header.length + bytes.length;
        }
        const end = new Uint8Array([...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(directory.length),
            ...u16(directory.length), ...u32(directorySize), ...u32(offset), ...u16(0)]);
        return [...chunks, ...directory, end];
    }
    function workbook({ headers, rows }) {
        const xml = value => String(value)
            .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "\ufffd")
            .replace(/_x[0-9a-f]{4}_/gi, token => "_x005F" + token)
            .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\r", "&#13;");
        const letters = headers.map((_, i) => (i >= 26 ? String.fromCharCode(64 + Math.floor(i / 26)) : "") + String.fromCharCode(65 + i % 26));
        const range = "A1:" + letters.at(-1) + (rows.length + 1);
        const cols = headers.map((label, i) => {
            const width = Math.min(48, Math.max(12, label.length + 2, ...rows.slice(0, 50).map(row => String(row[i]).length + 2)));
            return '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + width + '" customWidth="1"/>';
        }).join("");
        const data = [headers, ...rows].map((row, i) => {
            const cells = row.map((value, j) => {
                const ref = '<c r="' + letters[j] + (i + 1) + '"';
                if (typeof value === "number") return ref + ' t="n"><v>' + value + '</v></c>';
                if (typeof value === "boolean") return ref + ' t="b"><v>' + Number(value) + '</v></c>';
                return ref + ' t="inlineStr"><is><t xml:space="preserve">' + xml(value) + '</t></is></c>';
            }).join("");
            return '<row r="' + (i + 1) + '">' + cells + '</row>';
        }).join("");
        const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
        const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
        const relationship = (type, target) =>
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' +
            rel + '/' + type + '" Target="' + target + '"/></Relationships>';
        return zip({
            "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
                '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
                '<Default Extension="xml" ContentType="application/xml"/>' +
                '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
                '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
            "_rels/.rels": relationship("officeDocument", "xl/workbook.xml"),
            "xl/workbook.xml": '<workbook xmlns="' + main + '" xmlns:r="' + rel +
                '"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
            "xl/_rels/workbook.xml.rels": relationship("worksheet", "worksheets/sheet1.xml"),
            "xl/worksheets/sheet1.xml": '<worksheet xmlns="' + main + '"><dimension ref="' + range +
                '"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
                '<cols>' + cols + '</cols><sheetData>' + data + '</sheetData><autoFilter ref="' + range + '"/></worksheet>'
        });
    }
    function exportFile(format, { headers, rows }) {
        if (format === "xlsx") return new Blob(workbook({ headers, rows }),
            { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
        if (format === "csv") return new Blob(["\ufeff", [headers, ...rows].map(row => row.map(csvCell).join(",")).join("\r\n"), "\r\n"],
            { type: "text/csv;charset=utf-8" });
        if (format === "json") {
            const records = rows.map(row => Object.fromEntries(headers.map((key, i) => [key, row[i]])));
            return new Blob([JSON.stringify(records, null, 2)], { type: "application/json" });
        }
        throw new Error("Unknown spreadsheet format.");
    }

    function mount(container, { capture, onChange = () => {} }) {
        const document = container.ownerDocument;
        const create = (tag, text, className) => {
            const node = document.createElement(tag);
            if (text !== undefined) node.textContent = text;
            if (className) node.className = className;
            return node;
        };
        const button = (text, action, className = "secondary") => {
            const node = create("button", text, className);
            node.type = "button";
            node.addEventListener("click", action);
            return node;
        };
        const checkbox = (text, action) => {
            const label = create("label"), input = create("input");
            input.type = "checkbox";
            input.checked = true;
            input.addEventListener("change", action);
            label.append(input, create("span", text));
            return label;
        };
        const select = label => {
            const field = create("select");
            field.setAttribute("aria-label", label);
            return field;
        };
        function options(field, tables) {
            field.replaceChildren(...tables.map((table, i) => {
                const option = create("option", table.name + " (" + table.rows.length + ")");
                option.value = String(i);
                return option;
            }));
        }
        let tables = [], active, pending, page, output, revision = 0;
        const pageSize = 25;
        const root = create("div", undefined, "tp-sheet");
        const actions = create("div", undefined, "tp-sheet-actions");
        const read = button("Extract page", scan, "primary");
        const reset = button("Clear", clear);
        const info = create("p", undefined, "help");
        const status = create("p", undefined, "help tp-sheet-status");
        status.setAttribute("role", "status");
        const picker = select("Detected table");
        const heading = create("strong");
        const preview = create("section", undefined, "tp-sheet-preview");
        const columns = create("details");
        const summary = create("summary");
        const checkboxes = create("div", undefined, "tp-sheet-columns");
        const dedup = checkbox("Remove duplicate rows", () => { page = 0; refresh(); });
        const counts = create("p", undefined, "tp-sheet-counts");
        const scroller = create("div", undefined, "tp-sheet-grid");
        scroller.tabIndex = 0;
        scroller.setAttribute("role", "region");
        scroller.setAttribute("aria-label", "Table preview");
        const pages = create("div", undefined, "tp-sheet-actions");
        const position = create("span");
        const download = create("div", undefined, "tp-sheet-actions");
        const chooser = create("div", undefined, "tp-sheet-actions");
        const source = select("Table to add");
        const warning = create("p", undefined, "help tp-sheet-warning");
        warning.textContent = "Some page data exceeded the extraction limits. Check the preview before exporting.";
        actions.append(read, reset);
        picker.addEventListener("change", () => show(tables[Number(picker.value)]));
        chooser.append(source, button("Add rows", () => {
            try { append(pending[Number(source.value)]); }
            catch (error) { report(error.message, true); endScan(); }
        }, "primary"),
            button("Cancel", () => { endScan(); report(""); }));
        columns.append(summary, checkboxes);
        const previous = button("Previous", () => { page--; renderPage(); });
        const next = button("Next", () => { page++; renderPage(); });
        pages.append(previous, position, next);
        download.append(create("span", "Download"));
        for (const [label, format] of [["Excel", "xlsx"], ["CSV", "csv"], ["JSON", "json"]]) {
            const action = button(label, () => save(format));
            action.setAttribute("aria-label", "Download " + label);
            download.append(action);
        }
        preview.append(heading, picker, warning, columns, dedup, counts, scroller, pages, download);
        root.append(info, actions, status, chooser, preview);
        container.replaceChildren(root);

        function report(message, error = false) {
            status.textContent = message;
            status.dataset.error = String(error);
        }
        function endScan() {
            pending = null;
            chooser.hidden = true;
            source.replaceChildren();
            picker.disabled = read.disabled = false;
        }
        function show(table, notify = true) {
            revision++;
            endScan();
            report("");
            active = table;
            heading.hidden = !table || tables.length > 1;
            heading.textContent = table?.name ?? "";
            preview.hidden = reset.hidden = !table;
            picker.hidden = tables.length < 2;
            read.hidden = table?.allowAppend === false;
            if (!table) {
                read.textContent = "Extract page";
                info.textContent = "Read visible tables and lists from the selected tab. This preview stays in the panel until you clear it or close the panel.";
                output = null;
                checkboxes.replaceChildren();
                counts.textContent = "";
                scroller.replaceChildren();
                if (notify) onChange(null);
                return;
            }
            read.textContent = "Add current page";
            info.textContent = table.comparison
                ? "Compare tabs side by side. Downloads use one row per tab."
                : table.allowAppend
                ? "Open the next page in the selected tab, then add its rows. The headings must match."
                : "Choose columns and check the preview. Download your results before closing the panel.";
            page = 0;
            warning.hidden = !table.truncated;
            columns.open = false;
            dedup.querySelector("input").checked = true;
            checkboxes.replaceChildren(...table.headers.map(header => checkbox(header, () => {
                page = 0;
                refresh();
            })));
            refresh();
            if (notify) onChange(true);
        }
        function open(data) {
            tables = [normalize(data)];
            options(picker, tables);
            show(tables[0]);
        }
        function clear() {
            tables = [];
            picker.replaceChildren();
            show(null);
        }
        function refresh() {
            const indices = [];
            checkboxes.querySelectorAll("input").forEach((input, i) => { if (input.checked) indices.push(i); });
            summary.textContent = "Columns (" + indices.length + " of " + active.headers.length + ")";
            output = indices.length ? project(active, indices, dedup.querySelector("input").checked) : null;
            for (const control of download.querySelectorAll("button")) control.disabled = !output;
            scroller.hidden = !output;
            pages.hidden = !output || output.rows.length <= pageSize;
            if (!output) {
                counts.textContent = "Choose at least one column.";
                scroller.replaceChildren();
                return;
            }
            const n = output.rows.length, hidden = active.rows.length - n;
            counts.textContent = n + (n === 1 ? " row" : " rows") + (hidden ? " · " + hidden + " duplicate" + (hidden === 1 ? "" : "s") + " hidden" : "");
            renderPage();
        }
        function renderPage() {
            const start = page * pageSize, end = Math.min(start + pageSize, output.rows.length);
            const table = create("table"), head = create("thead"), body = create("tbody");
            const row = (cells, tag) => {
                const tr = create("tr");
                for (const value of cells) {
                    const cell = create(tag, String(value));
                    if (tag === "th") cell.scope = "col";
                    tr.append(cell);
                }
                return tr;
            };
            if (active.comparison) {
                table.className = "tp-sheet-comparison";
                const records = output.rows.slice(start, end);
                head.append(row(["Field", ...records.map((_, i) => "Tab " + (start + i + 1))], "th"));
                for (const [index, header] of output.headers.entries()) {
                    if (index === 0 && header === "#" && output.headers.length > 1) continue;
                    const tr = row(records.map(record => record[index]), "td");
                    const label = create("th", header);
                    label.scope = "row";
                    tr.prepend(label);
                    body.append(tr);
                }
            } else {
                head.append(row(output.headers, "th"));
                for (const cells of output.rows.slice(start, end)) body.append(row(cells, "td"));
            }
            table.append(head, body);
            scroller.replaceChildren(table);
            scroller.scrollTop = 0;
            scroller.scrollLeft = 0;
            position.textContent = (start + 1) + "–" + end + " of " + output.rows.length;
            previous.disabled = !start;
            next.disabled = end >= output.rows.length;
        }
        function matchesHeadings(table) {
            return table.headers.length === active.headers.length && active.headers.every(header => table.headers.includes(header));
        }
        function append(data) {
            if (!active) throw new Error("Open a table before adding rows.");
            const table = normalize(data);
            if (!matchesHeadings(table)) throw new Error("No matching headings found. Your current preview is unchanged.");
            const order = active.headers.map(header => table.headers.indexOf(header));
            const rows = table.rows.map(row => order.map(i => row[i]));
            const merged = normalize({ ...active, rows: [...active.rows, ...rows], truncated: active.truncated || table.truncated });
            revision++;
            endScan();
            Object.assign(active, merged);
            const index = tables.indexOf(active);
            options(picker, tables);
            picker.value = String(index);
            warning.hidden = !active.truncated;
            page = 0;
            refresh();
            report("Added " + rows.length + (rows.length === 1 ? " row." : " rows."));
        }
        async function scan() {
            if (read.disabled || read.hidden) return;
            const id = ++revision;
            read.disabled = picker.disabled = true;
            report("Reading the selected tab…");
            try {
                const result = await capture();
                if (revision !== id) return;
                const found = result.tables.map(table => normalize({ ...table, truncated: result.truncated || table.truncated }));
                if (!found.length) throw new Error("No visible tables or repeated items found. Open a page with a table or product list.");
                if (!active) {
                    tables = found;
                    options(picker, tables);
                    show(tables[0]);
                    return;
                }
                const matches = found.filter(matchesHeadings);
                if (!matches.length) throw new Error("No matching headings found. Your current preview is unchanged.");
                if (matches.length === 1) return append(matches[0]);
                pending = matches;
                options(source, pending);
                chooser.hidden = false;
                report("Choose the matching table to add.");
            } catch (error) {
                if (revision === id) report(error.message || "Could not read the selected tab.", true);
            } finally {
                if (revision === id && !pending) endScan();
            }
        }
        function save(format) {
            if (!output) return;
            try {
                const link = create("a");
                link.download = "tabpilot." + format;
                const url = URL.createObjectURL(exportFile(format, output));
                link.href = url;
                root.append(link);
                try { link.click(); }
                finally {
                    link.remove();
                    setTimeout(() => URL.revokeObjectURL(url), 30000);
                }
            } catch {
                report("Could not create the file. Try a smaller table.", true);
            }
        }
        show(null, false);
        function canAppend(data) {
            if (!active || active.comparison) return false;
            try { return matchesHeadings(normalize(data)); }
            catch { return false; }
        }
        return { open, append, canAppend, clear, capture: scan, hasData: () => Boolean(active) };
    }
    globalThis.TabPilotSpreadsheet = Object.freeze({ mount });
})();
