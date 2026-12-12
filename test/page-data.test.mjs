import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { Usage } from "@openai/agents";
import { TaskManager } from "../task-manager.mjs";
import { createConfiguredModel } from "../agent-models.mjs";

const source = (await Promise.all(["tab-access.js", "page-extract.js", "page-data.js"].map(file =>
    readFile(new URL("../" + file, import.meta.url), "utf8")))).join("\n");
const { tabPilotReadPages: readPages } = vm.runInNewContext(source + "\n;({tabPilotReadPages})", { URL });
const pages = [1, 2].map(tabId => ({ tabId, url: `https://shop${tabId}.example/details?private=hidden` }));
const analysis = { provider: "meta", model: "fixture", executionMode: "extension", fields: ["Price"] };
const values = pages.map(({ tabId }) => ({ title: "Test " + tabId, heading: "Desk", text: "Desk €" + tabId }));
const permit = async tabId => pages[tabId - 1];
const clone = value => JSON.parse(JSON.stringify(value));

test("page excerpts exclude editor contents, hidden text and form data", () => {
    const dom = new JSDOM(`<title>Shop</title><h1>Desk</h1><p>€200</p>
        <input value="private"><textarea>private</textarea><select><option>private</option></select>
        <div style="opacity:0">private</div><div hidden>private</div><p contenteditable>private</p>
        <div aria-hidden="true">private</div><script>private</script>`, {runScripts:"outside-only"});
    const result = dom.window.eval(source + "\ntabPilotPageExcerpt()");
    assert.equal(result.title, "Shop");
    assert.equal(result.heading, "Desk");
    assert.match(result.text, /€200/);
    assert.doesNotMatch(result.text, /private/);
    dom.window.close();
});

test("excerpts omit collapsed details and hidden roots before model analysis", () => {
    const dom = new JSDOM(`<details><summary>Shipping</summary>private <b>private</b></details>
        <details open><summary>Stock</summary>Available</details>`, {runScripts:"outside-only"});
    const excerpt = () => dom.window.eval(source + "\ntabPilotPageExcerpt()").text;
    assert.equal(excerpt(), "Shipping\nStock\nAvailable");
    dom.window.document.body.style.display = "none";
    assert.equal(excerpt(), "");
    dom.window.document.body.style.display = "";
    dom.window.document.documentElement.hidden = true;
    assert.equal(excerpt(), "");
    dom.window.close();
});

test("local price matches do not consume an ID from the previous table cell", async () => {
    const browser = { permitted: permit, readPage: async () => ({
        title: "Catalog", heading: "SKU", text: "42\n€199\n73\n$ 179\n79 EUR"
    }) };
    const { sheet } = await readPages({ browser }, { kind: "comparison", pages });
    assert.equal(sheet.rows[0][4], "€199, $ 179, 79 EUR");
});

test("comparison reads different selected tabs concurrently in selection order without model requests", async () => {
    const started = [], first = Promise.withResolvers();
    const browser = { permitted: permit, readPage(id, fn, url) {
        started.push(id);
        assert.equal(fn.name, "tabPilotPageExcerpt");
        assert.equal(url, pages[id - 1].url);
        return id === 1 ? first.promise : values[1];
    }};
    const result = readPages({ browser }, { kind: "comparison", pages });
    assert.deepEqual(started, [1, 2]);
    first.resolve(values[0]);
    const { sheet } = await result;
    assert.deepEqual(clone(sheet.rows.map(r => [r[1], r[2], r[4]])), [["Test 1","shop1.example","€1"],["Test 2","shop2.example","€2"]]);
    assert.doesNotMatch(JSON.stringify(sheet), /private/);
    for (const invalid of [[pages[0]], [pages[0],pages[0]], [pages[1],{tabId:3,url:"chrome://settings/"}]]) {
        await assert.rejects(readPages({ browser }, { kind:"comparison", pages:invalid }), /selection/);
    }
    assert.equal(started.length,2);
});

test("AI comparison rechecks access, sends only bounded excerpts and rejects changing tabs", async () => {
    let calls = 0;
    const runtimeAgent = async (method, payload) => {
        calls++;
        assert.equal(method,"analyze-pages");
        assert.doesNotMatch(JSON.stringify(payload),/private|shop1.example|apiKey|tabId/);
        assert.equal(payload.pages.length, 2);
        return {analysis:{rows:[["€1"],["€2"]]}};
    };
    const browser = {permitted:permit,readPage:async id=>values[id-1]};
    const request = {kind:"comparison",pages,analysis:{...analysis,apiKey:"unused"}};
    const result = await readPages({browser,runtimeAgent},request);
    assert.equal(result.sheet.rows[0].at(-1),"€1");
    browser.permitted = async () => ({url:"https://another.example/"});
    await assert.rejects(readPages({browser,runtimeAgent},request),/tab changed/);
    assert.equal(calls,1);
    browser.permitted = permit;
    await assert.rejects(readPages({browser,runtimeAgent:async (...args)=>{
        browser.permitted=async()=>{throw new Error("Access disabled");};
        return runtimeAgent(...args);
    }},request),/Access disabled/);
});

async function setup(t, configure) {
    const manager = new TaskManager({ store:{load:async()=>[]},browser:async()=>[],autoTick:false,
        serviceOptions:{configure,executionMode:"extension",env:{META_API_KEY:"fake-key",OPENAI_API_KEY:"unused",
            AGENT_MODEL:analysis.model,AGENT_PROVIDER:analysis.provider}} });
    t.after(()=>manager.close());
    await manager.connected({scope:crypto.randomUUID(),profileId:crypto.randomUUID()});
    const payload={...analysis,sessionId:manager.sessionId,kind:"comparison",pages:values.map(({title,text})=>({title,text}))};
    return {manager,payload};
}

test("real Meta adapter uses one tool-free, metered request and spending limits apply to AI data tools", async t => {
    const calls = [];
    const {manager,payload}=await setup(t, async env=>{
        assert.equal(env.OPENAI_API_KEY,undefined);
        return createConfiguredModel(env,{browser:true,fetch:async(url,init)=>{
            const body=JSON.parse(init.body);
            calls.push({url,body});
            return Response.json({ id:"resp-1",object:"response",model:"fixture",status:"completed",
                output:[{id:"msg-1",type:"message",role:"assistant",status:"completed",content:[{type:"output_text",
                    text:JSON.stringify({rows:[{page:2,values:["€2"]},{page:1,values:["€1"]}]}),annotations:[]}]}],
                usage:{input_tokens:100,output_tokens:30,total_tokens:130,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}
            });
        }});
    });
    const mode={executionMode:"extension"};
    await manager.command("usage-settings",{...mode,provider:"meta",model:"fixture",inputUsd:1,outputUsd:2,dailyUsd:0.0001,monthlyUsd:null});
    const result=await manager.command("analyze-pages",payload);
    assert.deepEqual(result.analysis.rows,[["€1"],["€2"]]);
    assert.match(String(calls[0].url),/^https:\/\/api\.meta\.ai\/v1\/responses/);
    assert.equal(calls[0].body.store,false);
    assert.equal(calls[0].body.tools?.length??0,0);
    assert.match(JSON.stringify(calls[0].body.input),/Desk €1/);
    const {usage}=await manager.command("usage-report",mode);
    assert.equal(usage.today.inputTokens,100);
    assert.equal(usage.recent[0].kind,"comparison");
    assert.equal(usage.recent[0].status,"completed");
    assert.equal(manager.snapshot().jobs.length,0);
    assert.doesNotMatch(JSON.stringify(usage), /Desk|fake-key/);
    await assert.rejects(manager.command("analyze-pages",payload),/spending limit/);
    assert.equal(calls.length,1);
});

test("data analysis validates the session, mode, headers and model output without leaking provider errors",async t=>{
    let output, called=0;
    const {manager,payload}=await setup(t,async()=>({model:{async getResponse(){
        called++;
        if(!output)throw new Error("provider echoed fake-key");
        return {output:[{type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:output}]}],
            usage:new Usage({requests:1,inputTokens:10,outputTokens:20})};
    }},close:async()=>{}}));
    for(const invalid of [{sessionId:crypto.randomUUID()},{executionMode:"bridge"},{model:"changed"},{fields:["Price","price"]},{apiKey:"secret"},{pages:[]}]){
        await assert.rejects(manager.command("analyze-pages",{...payload,...invalid}));
    }
    assert.equal(called,0);
    await assert.rejects(manager.command("analyze-pages",payload),/^Error: Analysis failed/);
    for(const malformed of ["not json",'{"rows":[{"page":1,"values":[]}]}','{"rows":[{"page":1,"values":["value"]}]}']){
        output=malformed;
        await assert.rejects(manager.command("analyze-pages",payload),/table|columns|every tab/);
    }
    output='{"rows":[{"page":1,"values":["€200"]},{"page":1,"values":[null]}]}';
    const result=await manager.command("analyze-pages",{...payload,kind:"extraction",pages:payload.pages.slice(0,1)});
    assert.deepEqual(result.analysis.rows,[["€200"],[""]]);
});
