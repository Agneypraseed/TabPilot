// Runs in the tab's isolated world. Read rendered text, excluding form and editor contents.
function tabPilotPageExcerpt() {
    const root = document.body;
    if (!root) return { text: "", title: "", heading: "" };
    const excluded = 'script,style,noscript,template,textarea,input,select,option,svg,canvas,[contenteditable]:not([contenteditable="false"]),[aria-hidden="true"],[hidden],[role="textbox"]';
    function hidden(element) {
        if (element.matches(excluded)) return true;
        const style = getComputedStyle(element);
        return style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" ||
            style.opacity === "0" || style.contentVisibility === "hidden";
    }
    // TreeWalker skips its root. Closed details render only their first direct summary.
    if (hidden(document.documentElement) || hidden(root)) return { text: "", title: "", heading: "" };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            const parent = node.parentElement;
            if (parent.localName === "details" && !parent.open && node !== parent.querySelector(":scope > summary"))
                return NodeFilter.FILTER_REJECT;
            return node.nodeType === Node.TEXT_NODE || !hidden(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        }
    });
    let node, text = "", heading = "", visited = 0;
    while ((node = walker.nextNode())) {
        if (++visited > 10000 || text.length >= 16000) break;
        if (node.nodeType !== Node.TEXT_NODE) continue;
        const part = node.data.slice(0, 16001).replace(/\s+/g, " ").trim();
        if (!part) continue;
        if (!heading && node.parentElement.closest('h1,[role="heading"]')) heading = part.slice(0, 250);
        text += (text ? "\n" : "") + part;
    }
    return { title: document.title.slice(0, 300), text: text.slice(0, 16000), heading, truncated: Boolean(node) || text.length > 16000 };
}

async function tabPilotReadPages({ browser, runtimeAgent }, { kind, pages, analysis }) {
    const comparing = kind === "comparison";
    if (!["table", "extraction", "comparison"].includes(kind) || !Array.isArray(pages) ||
        (comparing ? pages.length < 2 || pages.length > 6 : pages.length !== 1) ||
        pages.some(page => !Number.isSafeInteger(page?.tabId) || page.tabId < 0 || !TabPilotTabAccess.supported(page.url)) ||
        new Set(pages.map(page => page.tabId)).size !== pages.length)
        throw new Error("Review your selection. Choose one web tab to extract or two to six different tabs to compare.");
    if (kind === "table") {
        const data = await browser.readPage(pages[0].tabId, tabPilotExtractPage, pages[0].url);
        return { ok: true, data };
    }
    const excerpts = await Promise.all(pages.map(({ tabId, url }) => browser.readPage(tabId, tabPilotPageExcerpt, url)));
    if (excerpts.some(page => !page?.text)) throw new Error("A selected tab has no readable text. Check the pages and try again.");
    // The first page may have navigated or lost access while other pages were still being read.
    const verify = () => Promise.all(pages.map(async page => {
        if ((await browser.permitted(page.tabId)).url !== page.url) throw new Error("A tab changed. Review the selection and try again.");
    }));
    await verify();
    const sources = excerpts.map((page, i) => [String(i + 1), page.title, new URL(pages[i].url).host]);
    if (!analysis) {
        if (!comparing) throw new Error("Select the columns to extract.");
        const rows = excerpts.map(({ heading, text }, i) => {
            // A symbol on the next line starts a new value, e.g. a price after a numeric SKU.
            const prices = text.match(/(?:[$€£₹¥]\s*\d[\d.,]*|\d[\d.,]*(?: *[$€£₹¥]|\s*(?:USD|EUR|GBP|INR)\b))/gi) || [];
            return [...sources[i], heading, [...new Set(prices)].slice(0, 4).join(", ").slice(0, 250), text.slice(0, 320).replace(/\s+/g," ")];
        });
        return { ok: true, sheet: { name: "Tab comparison", headers: ["#", "Title", "Site", "Heading", "Prices found", "Excerpt"], rows } };
    }
    const { executionMode, sessionId, provider, model, fields } = analysis;
    const limit = Math.min(16000, Math.floor(36000 / excerpts.length));
    const response = await runtimeAgent("analyze-pages", { executionMode, sessionId, provider, model, kind, fields,
        pages: excerpts.map(({ title, text }) => ({ title, text: text.slice(0, limit) })) });
    const rows = response.analysis?.rows;
    if (!Array.isArray(rows) || (comparing && rows.length !== pages.length)) throw new Error("Analysis unavailable. Reload TabPilot and check the selected model.");
    await verify();
    const truncated = excerpts.some(page => page.truncated || page.text.length > limit) || rows.length === 100;
    const sheet = comparing
        ? { name: "AI comparison", headers: ["#", "Title", "Site", ...fields], rows: rows.map((row, i) => [...sources[i], ...row]) }
        : { name: "AI extraction", headers: fields, rows };
    return { ok: true, sheet: { ...sheet, truncated } };
}
