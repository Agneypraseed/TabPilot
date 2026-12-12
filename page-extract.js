// Serialized into the selected tab's isolated world. Only collect rendered text,
// never form values, hidden metadata or instructions embedded in the page.
function tabPilotExtractPage() {
    const result = { tables: [], truncated: false };
    const maxCols = 48, maxCell = 2048;
    let rowsLeft = 1000, charsLeft = 600000;
    const tableSelector = 'table,[role="table"],[role="grid"]';
    const excluded = 'script,style,noscript,template,textarea,select,input,option,svg,canvas,[role="textbox"],[contenteditable]:not([contenteditable="false"]),[hidden],[aria-hidden="true"]';
    const visibility = new WeakMap();
    function visible(el) {
        if (!el) return false;
        if (visibility.has(el)) return visibility.get(el);
        const parent = el.parentElement;
        const style = window.getComputedStyle(el);
        const show = !el.matches(excluded) && style.display !== "none" && style.visibility !== "hidden" &&
            style.visibility !== "collapse" && style.opacity !== "0" && style.contentVisibility !== "hidden" &&
            (!parent || ((!parent.matches("details:not([open])") || el.matches("summary")) && visible(parent)));
        visibility.set(el, show);
        return show;
    }
    const clean = text => text.replace(/\s+/g, " ").trim();
    function read(el, table) {
        if (!visible(el)) return "";
        let text = "";
        const walk = node => {
            if (node.nodeType === 3) text += node.data.slice(0, maxCell + 1);
            else if (node.nodeType === 1 && visible(node) && (node === el || !node.matches(tableSelector))) {
                const separate = node.tagName === "BR" || window.getComputedStyle(node).display !== "inline";
                if (separate) text += " ";
                for (const child of node.childNodes) {
                    if (text.length > maxCell * 2) { table.truncated = true; break; }
                    walk(child);
                }
                if (separate) text += " ";
            }
        };
        walk(el);
        const value = clean(text);
        if (value.length > maxCell) table.truncated = true;
        return value.slice(0, maxCell);
    }
    function addRow(table, row) {
        const size = row.reduce((sum, cell) => sum + cell.length, 0);
        if (!size) return true;
        if (!rowsLeft || size > charsLeft) {
            table.truncated = result.truncated = true;
            return false;
        }
        rowsLeft--;
        charsLeft -= size;
        table.rows.push(row);
        return true;
    }
    function full() {
        if (result.tables.length < 8 && rowsLeft && charsLeft) return false;
        result.truncated = true;
        return true;
    }
    function collectTable(root) {
        const table = { name: "", headers: [], rows: [], truncated: false };
        table.name = read(root.querySelector(":scope > caption"), table).slice(0, 100) ||
            "Table " + (result.tables.length + 1);
        // Keep spanned row and column headings aligned with their data.
        const spans = new Map(), headerRows = [], shown = new Set();
        let lastGroup;
        for (const tr of root.querySelectorAll('tr,[role="row"]')) {
            if (!visible(tr) || tr.closest(tableSelector) !== root) continue;
            const cells = Array.from(tr.querySelectorAll('th,td,[role="cell"],[role="columnheader"],[role="gridcell"],[role="rowheader"]'))
                .filter(cell => cell.closest('tr,[role="row"]') === tr);
            if (!cells.length) continue;
            if (tr.parentElement !== lastGroup) spans.clear();
            lastGroup = tr.parentElement;
            const row = [];
            for (const [index, span] of spans) {
                row[index] = span.value;
                if (--span.left <= 0) spans.delete(index);
            }
            let col = 0;
            for (const cell of cells) {
                while (row[col] !== undefined) col++;
                if (col >= maxCols) { table.truncated = true; break; }
                const value = read(cell, table);
                const span = cell.colSpan || 1;
                if (col + span > maxCols) table.truncated = true;
                for (let i = 0; i < span && col < maxCols; i++, col++) {
                    if (visible(cell)) shown.add(col);
                    row[col] = value;
                    if (cell.rowSpan > 1 || cell.rowSpan === 0)
                        spans.set(col, { value, left: cell.rowSpan === 0 ? Infinity : cell.rowSpan - 1 });
                }
            }
            if (!table.rows.length && (tr.closest("thead") ||
                cells.every(cell => cell.matches('th:not([scope="row"]),[role="columnheader"]')))) {
                if (headerRows.length < 8) headerRows.push(row);
                else table.truncated = true;
            } else if (!addRow(table, row)) break;
        }
        if (!table.rows.length) return;
        // A hidden cell leaves a gap. Only drop columns hidden across all rows.
        const indices = [...shown].sort((a, b) => a - b);
        table.headers = indices.map(index =>
            [...new Set(headerRows.map(row => row[index]).filter(Boolean))].join(" / ").slice(0, maxCell) || "Column " + (index + 1));
        table.rows = table.rows.map(row => indices.map(i => row[i] ?? ""));
        result.tables.push(table);
    }
    for (const root of document.querySelectorAll(tableSelector)) {
        if (!visible(root)) continue;
        if (full()) break;
        collectTable(root);
    }

    // Group siblings, avoiding navigation and nested lists already included in a card.
    const groups = new Map(), used = new WeakSet();
    const cardSelector = 'article,li,[role="listitem"],[itemtype*="/Product"],.product,.card,.result,[class*="product-card" i],[class*="product-item" i]';
    for (const card of document.querySelectorAll(cardSelector)) {
        if (!card.parentElement || card.closest('nav,[role="navigation"],footer,' + tableSelector)) continue;
        let group = groups.get(card.parentElement);
        if (!group) groups.set(card.parentElement, group = []);
        if (group.length <= 1000) group.push(card);
    }
    const first = (card, selector) => Array.from(card.querySelectorAll(selector)).find(visible);
    for (const [parent, group] of groups) {
        if (group.length < 2 || used.has(parent.closest(cardSelector)) || !visible(parent)) continue;
        if (full()) break;
        const table = { name: "", headers: ["Item", "Price", "Details", "Link"], rows: [], truncated: false };
        for (const card of group) {
            if (!visible(card)) continue;
            const text = read(card, table);
            if (!text) continue;
            const anchor = first(card, "a[href]");
            const heading = read(first(card, 'h1,h2,h3,h4,h5,h6,[itemprop="name"],[class*="title" i]'), table) || read(anchor, table);
            const price = read(first(card, '[itemprop="price"],[class*="price" i]'), table) ||
                text.match(/(?:[$€£¥₹]\s*[\d.,]+|[\d.,]+\s*(?:USD|EUR|GBP|€|£))/i)?.[0] || "";
            let link = "";
            if (anchor) {
                try {
                    const url = new URL(anchor.href);
                    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
                        if (url.href.length <= maxCell) link = url.href;
                        else table.truncated = true;
                    }
                } catch { /* Skip malformed links. */ }
            }
            const details = heading ? clean(text.replace(heading, "").replace(price, "")) : "";
            if (!addRow(table, [heading || text, price, details, link])) break;
            used.add(card);
        }
        if (!table.rows.length) continue;
        const columns = table.headers.map((_, i) => i).filter(i => table.rows.some(row => row[i]));
        table.headers = columns.map(i => table.headers[i]);
        table.rows = table.rows.map(row => columns.map(i => row[i]));
        table.name = (table.headers.includes("Price") ? "Products " : "List ") + (result.tables.length + 1);
        result.tables.push(table);
    }
    return result;
}
