import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {z} from 'zod';
import {verifyReadback} from '../dist/completion.js';
import {flattenInputs} from '../dist/bindings.js';
import {extractGrounded} from '../dist/extract.js';
import {formatMcpResult} from '../dist/mcp-format.js';
import * as sdk from '../dist/index.js';
import {fixtureBrowser, engine} from './helpers.mjs';

let browser;
before(async()=>{browser=await fixtureBrowser();});
after(async()=>{await browser.close();});

test('235 multiline readback rejects flattened preformatted value', async()=>{
  const inputs=flattenInputs({note:'First line\n  Second line'}).map(i=>({...i,applied:true}));
  const snapshot={id:'s',url:'https://example.invalid/',title:'Notes',elements:[],scroll:{y:0,maxY:0,height:720},truncated:false,truncatedTexts:false,truncatedElements:false,
    texts:[{id:'note',frame:0,text:'First line Second line',context:'Note First line Second line',role:'definition'}],
    records:[{id:'record',frame:0,textIds:['note'],context:'Note First line Second line',readOnly:true}]};
  const result=await verifyReadback(new Map(),snapshot,'Save note',inputs,async()=>({answers:{completion:{choice:'complete',confidence:1},read_0:{choice:'note',confidence:1}}}));
  assert.equal(result,undefined);
});

test('235 multiline readback accepts preserved multiline value', async()=>{
  const inputs=flattenInputs({note:'First line\n  Second line'}).map(i=>({...i,applied:true}));
  const snapshot={id:'s',url:'https://example.invalid/',title:'Notes',elements:[],scroll:{y:0,maxY:0,height:720},truncated:false,truncatedTexts:false,truncatedElements:false,
    texts:[{id:'note',frame:0,text:'First line\n  Second line',context:'Note First line\n  Second line',role:'definition'}],
    records:[{id:'record',frame:0,textIds:['note'],context:'Note First line\n  Second line',readOnly:true}]};
  const result=await verifyReadback(new Map(),snapshot,'Save note',inputs,async()=>({answers:{completion:{choice:'complete',confidence:1},read_0:{choice:'note',confidence:1}}}));
  assert.equal(result?.stage,'final');
});

test('233 extraction preserves mixed checkbox state', async()=>{
  const snapshot={id:'s',url:'https://example.invalid/',title:'Items',elements:[],scroll:{y:0,maxY:0,height:720},truncated:false,truncatedTexts:false,truncatedElements:false,
    texts:[{id:'all',frame:0,text:'All items',context:'All items',role:'checkbox',value:'mixed'}],records:[]};
  const result=await extractGrounded(snapshot,'Read state',z.object({state:z.enum(['mixed','true','false'])}),()=>engine(()=>c=>c?.value==='mixed'),new AbortController().signal,10);
  assert.equal(result.data.state,'mixed');
});

test('232 transformed extraction value is marked as not original', async()=>{
  const out=formatMcpResult('extract',{data:{token:'IDENTIFIER'},evidence:{}},{});
  const meta=out.structuredContent;
  assert.ok(JSON.stringify(meta).includes('IDENTIFIER')===false);
  assert.ok(meta.transformed?.fields?.includes('data.token') || meta.redactedFields?.includes('data.token'));
});

test('230 scoped snapshot ignores hidden unrelated busy region', async () =>{
  const page=await (await browser.newContext()).newPage();
  await page.setContent('<aside hidden aria-busy="true"></aside><main id="work"><button>Use</button></main>');
  const snap=await new sdk.JevBrowser({page}).snapshot({scope:'#work'});
  assert.equal(snap.busy,false);
});

test('230 scoped snapshot keeps internal busy and ancestor busy', async () =>{
  const page=await (await browser.newContext()).newPage();
  await page.setContent('<div aria-busy="true"><main id="work"><button>Use</button></main></div>');
  const snap=await new sdk.JevBrowser({page}).snapshot({scope:'#work'});
  assert.equal(snap.busy,true);
  await page.setContent('<main id="work" aria-busy="true"><button>Use</button></main>');
  const snap2=await new sdk.JevBrowser({page}).snapshot({scope:'#work'});
  assert.equal(snap2.busy,true);
});

test('231 ancestor aria-disabled disables descendant button', async () =>{
  const page=await (await browser.newContext()).newPage();
  await page.setContent('<div role="group" aria-disabled="true"><button>Next</button></div><button>Free</button>');
  const snap=await new sdk.JevBrowser({page}).snapshot();
  const next=snap.elements.find(e=>e.name==='Next');
  const free=snap.elements.find(e=>e.name==='Free');
  assert.equal(next.disabled,true);
  assert.equal(free.disabled,false);
});

test('231 explicit aria-disabled false overrides ancestor', async () =>{
  const page=await (await browser.newContext()).newPage();
  await page.setContent('<div role="group" aria-disabled="true"><button aria-disabled="false">Next</button></div>');
  const snap=await new sdk.JevBrowser({page}).snapshot();
  assert.equal(snap.elements.find(e=>e.name==='Next').disabled,false);
});

test('234 fill_form revalidates after reorder and does not fill wrong row', async () =>{
  const page=await (await browser.newContext()).newPage();
  await page.setContent(`<table><tr role="row"><td>A</td><td><input id="qa" aria-label="Quantity A"></td></tr><tr role="row"><td>B</td><td><input id="qb" aria-label="Quantity B"></td></tr></table><script>document.querySelector('#qa').addEventListener('input',()=>{const rows=document.querySelectorAll('tr'); const a=rows[0].querySelector('td'); const b=rows[1].querySelector('td'); const t=a.textContent; a.textContent=b.textContent; b.textContent=t;});</script>`);
  const snap=await new sdk.JevBrowser({page}).snapshot();
  const qa=snap.elements.find(e=>e.name==='Quantity A');
  const qb=snap.elements.find(e=>e.name==='Quantity B');
  await assert.rejects(new sdk.JevBrowser({page}).native({command:'fill_form',fields:[{ref:qa.id,type:'textbox',value:'1'},{ref:qb.id,type:'textbox',value:'2'}]}),{code:'STALE_TARGET'});
  assert.equal(await page.locator('#qb').inputValue(),'');
});

test('230 scoped and whole snapshot include visible busy regions inside open ShadowRoot', async()=>{
  const page=await (await browser.newContext()).newPage();
  await page.setContent(`<main id="work"><div id="host"></div><button>Use</button></main>
<aside aria-busy="true" hidden></aside>
<script>host.attachShadow({mode:'open'}).innerHTML='<section aria-busy="true"><button>Loading items</button></section>'</script>`);
  const core=new sdk.JevBrowser({page});
  const scoped=await core.snapshot({scope:'#work'});
  const whole=await core.snapshot();
  assert.equal(scoped.busy,true);
  assert.equal(whole.busy,true);
  await core.close();
});

test('230 snapshot keeps visible busy region after output scan cap and clears it (#230)', async()=>{
  const page=await (await browser.newContext()).newPage();
  await page.setContent('<main id="work">'+'<span></span>'.repeat(6100)+'<section id="busy" aria-busy="true"><button>Loading</button></section></main>');
  const core=new sdk.JevBrowser({page});
  const whole=await core.snapshot();
  const capped=await core.snapshot({maxElements:1,maxTexts:1});
  const scoped=await core.snapshot({scope:'#work'});
  assert.equal(whole.truncatedElements,true);
  assert.equal(whole.busy,true);
  assert.equal(capped.busy,true);
  assert.equal(scoped.busy,true);
  await page.evaluate(()=>document.getElementById('busy').setAttribute('aria-busy','false'));
  assert.equal((await core.snapshot()).busy,false);
  assert.equal((await core.snapshot({scope:'#work'})).busy,false);
  await core.close();
});
