import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { crc32 } from "node:zlib";
import { JSDOM } from "jsdom";

const panelSource = await readFile(new URL("../spreadsheet.js", import.meta.url), "utf8");
const extractSource = await readFile(new URL("../page-extract.js", import.meta.url), "utf8");

function extract(html) {
    const { window } = new JSDOM(html, { url: "https://shop.example/search" });
    try {
        const result = vm.runInNewContext(extractSource + "\ntabPilotExtractPage()", { window, document: window.document, URL });
        return structuredClone(result);
    } finally { window.close(); }
}

function panel(t, capture = async () => ({ tables: [] })) {
    const { window } = new JSDOM("<main></main>");
    t.after(() => window.close());
    const container = window.document.querySelector("main");
    const files = [], changes = [];
    let blob;
    const context = {
        Blob, TextEncoder, setTimeout: fn => fn(),
        URL: {
            createObjectURL(value) { blob = value; return "blob:test"; },
            revokeObjectURL(url) { assert.equal(url, "blob:test"); blob = null; }
        }
    };
    window.HTMLAnchorElement.prototype.click = function() {
        assert.equal(this.href, "blob:test");
        files.push({ name: this.download, blob });
    };
    vm.runInNewContext(panelSource, context);
    const sheets = context.TabPilotSpreadsheet.mount(container, { capture, onChange: active => changes.push(active) });
    const find = selector => container.querySelector(selector);
    const all = selector => Array.from(container.querySelectorAll(selector));
    function click(text) {
        const button = all("button").find(button => button.textContent === text);
        assert.ok(button && !button.disabled, "Enabled button " + text);
        button.click();
    }
    function choose(label, index) {
        const field = find('[aria-label="' + label + '"]');
        field.value = String(index);
        field.dispatchEvent(new window.Event("change", { bubbles: true }));
    }
    function download(label) {
        click(label);
        assert.equal(blob, null);
        assert.equal(find("a"), null);
        return files.pop();
    }
    return { sheets, find, all, click, choose, download, changes };
}

test("isolated extraction reads rendered cells, aligns merged headers, and skips hidden or editable content", () => {
    const data = extract('<table><caption>Summer <em>catalog</em></caption><thead>' +
        '<tr><th rowspan="2">Item</th><th colspan="2">Cost</th></tr><tr><th>June</th><th>July</th></tr></thead>' +
        '<tr><th scope="row">Chair<span style="display:none">hidden</span></th><td>12<input value="secret"></td>' +
        '<td>15<textarea>hidden</textarea><span contenteditable>secret</span></td></tr>' +
        '<tr hidden><td>secret</td></tr><tr aria-hidden="true"><td>hidden</td></tr>' +
        '<tr><td>Desk</td><td>30</td><td>45</td></tr></table>' +
        '<table style="visibility:hidden"><tr><td>secret</td></tr></table>' +
        '<div role="grid"><div role="row"><div role="columnheader">Town</div></div>' +
        '<div role="row"><div role="gridcell">Berlin</div></div></div>');
    assert.equal(data.tables.length, 2);
    assert.deepEqual(data.tables[0], {
        name: "Summer catalog", headers: ["Item", "Cost / June", "Cost / July"],
        rows: [["Chair", "12", "15"], ["Desk", "30", "45"]], truncated: false
    });
    assert.deepEqual(data.tables[1].rows, [["Berlin"]]);
    assert.doesNotMatch(JSON.stringify(data), /secret|hidden/);
});

test("products and lists provide visible names, prices, details and web links only", () => {
    const data = extract('<nav><ul><li>Tools</li><li>Account</li></ul></nav>' +
        '<section><article><h2><a href="/hat">Hat</a></h2><span class="price">€16</span><p>Blue</p></article>' +
        '<article><a href="javascript:void(0)">Scarf</a><p>€12</p></article>' +
        '<article style="opacity:0">Hidden</article></section><ol><li>Monday</li><li>Friday</li></ol>');
    assert.equal(data.tables.length, 2);
    assert.deepEqual(data.tables[0].headers, ["Item", "Price", "Details", "Link"]);
    assert.deepEqual(data.tables[0].rows, [["Hat", "€16", "Blue", "https://shop.example/hat"], ["Scarf", "€12", "", ""]]);
    assert.deepEqual(data.tables[1].rows, [["Monday"], ["Friday"]]);
    assert.doesNotMatch(JSON.stringify(data), /javascript|Hidden|Account/);
});

test("extraction caps long cells and flags omitted columns", () => {
    const result = extract("<table><tr><td>" + "x".repeat(3000) + "</td>" + "<td>Y</td>".repeat(51) + "</tr></table>");
    assert.equal(result.tables[0].truncated, true);
    assert.equal(result.tables[0].headers.length, 48);
    assert.equal(result.tables[0].rows[0][0].length, 2048);
});

test("a hidden cell keeps the remaining visible columns aligned and omits editor contents", () => {
    const { tables } = extract("<table><tr><th>Title</th><th>Model</th><th hidden>Internal</th><th>Cost</th></tr>" +
        '<tr><td>Chair</td><td hidden>Secret</td><td hidden>101</td><td>25<span role="textbox">typed</span></td></tr></table>');
    assert.deepEqual(tables[0].headers, ["Title", "Model", "Cost"]);
    assert.deepEqual(tables[0].rows, [["Chair", "", "25"]]);
});

const products = { name: "Products", headers: ["Title", "Cost"], rows: [["Desk", 10], ["Desk", 10], ["Desk", 20]] };

test("page capture, source selection, merging reordered pages and choosing columns preserve the visible export", async t => {
    let source = [{ name: "Other", headers: ["Items"], rows: [["Page"]] }, products];
    const { sheets, choose, find, all, click, download } = panel(t, async () => ({ tables: source }));
    await sheets.capture();
    assert.equal(sheets.hasData(), true);
    choose("Detected table", 1);
    assert.match(find(".tp-sheet-counts").textContent, /2 rows · 1 duplicate/);
    source = [{ name: "Other", headers: ["Title"], rows: [["Mismatch"]] }];
    await sheets.capture();
    assert.match(find('[role="status"]').textContent, /No matching/);
    assert.equal(all("tbody tr").length, 2);
    source = [products, { headers: ["Cost", "Title"], rows: [[20, "Desk"], [8, "Pen"]], truncated: true }];
    await sheets.capture();
    choose("Table to add", 1);
    click("Add rows");
    assert.equal(find(".tp-sheet-warning").hidden, false);
    assert.equal(all("tbody tr").length, 3);
    all(".tp-sheet-columns input")[1].click();
    assert.equal(all("tbody tr").length, 2);
    assert.deepEqual(JSON.parse(await download("JSON").blob.text()), [{ Title: "Desk" }, { Title: "Pen" }]);
    find(".tp-sheet-preview > label input").click();
    assert.equal(all("tbody tr").length, 5);
    all(".tp-sheet-columns input")[0].click();
    assert.ok(find('[aria-label="Download Excel"]').disabled);
    sheets.clear();
    assert.equal(sheets.hasData(), false);
    assert.equal(find("tbody"), null);
});

test("AI results allow explicit matching appends without offering a direct page capture", async t => {
    let captures = 0;
    const { sheets, find, download, changes } = panel(t, async () => { captures++; return { tables: [] }; });
    assert.deepEqual(changes, []);
    assert.throws(() => sheets.append(products), /Open a table/);
    sheets.open({ ...products, allowAppend: false });
    const read = find(".tp-sheet-actions button");
    assert.equal(read.hidden, true);
    await sheets.capture();
    assert.equal(captures, 0);
    assert.throws(() => sheets.append({ headers: ["Another", "Cost"], rows: [["Pen", 2]] }), /matching headings/);
    sheets.append({ headers: ["Cost", "Title"], rows: [[20, "Desk"], [8, "Pen"]] });
    assert.deepEqual(JSON.parse(await download("JSON").blob.text()), [
        { Title: "Desk", Cost: 10 }, { Title: "Desk", Cost: 20 }, { Title: "Pen", Cost: 8 }
    ]);
    assert.equal(read.hidden, true);
    sheets.clear();
    assert.deepEqual(changes, [true, null]);
    assert.equal(read.hidden, false);
    await sheets.capture();
    assert.equal(captures, 1);
    assert.match(find('[role="status"]').textContent, /No visible tables/);
});

test("clear and explicit open ignore stale captures, and invalid replacement data leaves the preview intact", async t => {
    let pending = Promise.withResolvers();
    const { sheets, find, all, click, download } = panel(t, () => pending.promise);
    const first = sheets.capture();
    sheets.clear();
    pending.resolve({ tables: [products] });
    await first;
    assert.equal(sheets.hasData(), false);
    pending = Promise.withResolvers();
    const second = sheets.capture();
    sheets.open({ headers: ["Item"], rows: Array.from({ length: 28 }, (_, i) => [i]) });
    pending.resolve({ tables: [products] });
    await second;
    assert.equal(all("tbody tr").length, 25);
    click("Next");
    assert.equal(all("tbody tr").length, 3);
    assert.equal(JSON.parse(await download("JSON").blob.text()).length, 28);
    assert.throws(() => sheets.open({ headers: ["a"], rows: [[]] }), /match/);
    assert.throws(() => sheets.open({ headers: ["a"], rows: [[{}]] }), /single/);
    assert.throws(() => sheets.open({ headers: ["a"], rows: [["x".repeat(8193)]] }), /8,192/);
    assert.equal(find("td").textContent, "25");
});

test("CSV quotes separators, line breaks and untrusted formulas, and JSON keeps unique literal keys", async t => {
    const { sheets, find, download } = panel(t);
    const markup = '<img onerror="x">';
    sheets.open({ name: markup, headers: ["=bad", "__proto__", "Name", "Name", "Raw"],
        rows: [[" +SUM(1)", "@cmd", 'A "quote",\nline', -4, markup]] });
    assert.equal(find("img"), null);
    const csv = download("CSV");
    assert.equal(csv.name, "tabpilot.csv");
    assert.equal(await csv.blob.text(), '"\'=bad","__proto__","Name","Name (2)","Raw"\r\n' +
        '"\' +SUM(1)","\'@cmd","A ""quote"",\nline","-4","<img onerror=""x"">"\r\n');
    const json = JSON.parse(await download("JSON").blob.text());
    assert.equal(json[0].__proto__, "@cmd");
    assert.equal(json[0]["Name (2)"], -4);
    assert.equal(json[0].Raw, markup);
});

test("Excel downloads are valid ZIPs containing literal inline text, typed cells and no formulas", async t => {
    const { sheets, download } = panel(t);
    sheets.open({ headers: Array.from({ length: 27 }, (_, i) => "Column " + i),
        rows: [["=1+2", "€ <price> & tea", true, 123, ...Array(22).fill(""), "Last"]] });
    const file = download("Excel");
    assert.equal(file.name, "tabpilot.xlsx");
    const bytes = Buffer.from(await file.blob.arrayBuffer());
    const end = bytes.length - 22;
    assert.equal(bytes.readUInt32LE(end), 0x06054b50);
    const count = bytes.readUInt16LE(end + 10);
    assert.equal(count, 5);
    let offset = bytes.readUInt32LE(end + 16);
    const parts = new Map();
    for (let n = 0; n < count; n++) {
        assert.equal(bytes.readUInt32LE(offset), 0x02014b50);
        const size = bytes.readUInt32LE(offset + 24);
        const length = bytes.readUInt16LE(offset + 28);
        const path = bytes.subarray(offset + 46, offset + 46 + length).toString();
        const header = bytes.readUInt32LE(offset + 42);
        assert.equal(bytes.readUInt32LE(header), 0x04034b50);
        const start = header + 30 + length;
        const data = bytes.subarray(start, start + size);
        assert.equal(crc32(data), bytes.readUInt32LE(offset + 16));
        const { window } = new JSDOM(data.toString(), { contentType: "text/xml" });
        t.after(() => window.close());
        parts.set(path, window.document);
        offset += 46 + length;
    }
    assert.equal(offset, end);
    const sheet = parts.get("xl/worksheets/sheet1.xml");
    assert.ok(parts.has("[Content_Types].xml") && parts.has("_rels/.rels") && parts.has("xl/_rels/workbook.xml.rels") && parts.has("xl/workbook.xml"));
    assert.equal(sheet.querySelector("f"), null);
    assert.equal(sheet.querySelector('c[r="A2"] t').textContent, "=1+2");
    assert.equal(sheet.querySelector('c[r="B2"] t').textContent, "€ <price> & tea");
    assert.equal(sheet.querySelector('c[r="C2"]').getAttribute("t"), "b");
    assert.equal(sheet.querySelector('c[r="D2"] v').textContent, "123");
    assert.equal(sheet.querySelector('c[r="AA2"] t').textContent, "Last");
});
