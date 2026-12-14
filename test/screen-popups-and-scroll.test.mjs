import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {JevBrowser} from '../dist/index.js';
import {parseCommand,executeCommand} from '../dist/commands.js';
import {fixtureBrowser,httpServer} from './helpers.mjs';
import {parseCLI} from '../dist/cli-options.js';
import {launchOptionsHash} from '../dist/sessions.js';
let browser,server,root;
before(async()=>{
 browser=await fixtureBrowser();root=await mkdtemp(join(tmpdir(),'jev-screen-'));
 server=await httpServer((req,res)=>{res.setHeader('content-type','text/html');res.end('<p>Visible page</p><input aria-label="HIDDEN_ARIA_SECRET"><script>document.title="HIDDEN_TITLE_SECRET"</script>');});
});
after(async()=>{await server?.close();await browser?.close();await rm(root,{recursive:true,force:true});});
async function fixture(t,options={}){
 const context=await browser.newContext({viewport:{width:420,height:320},deviceScaleFactor:2});
 const page=await context.newPage();
 await page.setContent('<style>input{position:absolute;left:20px;top:20px;width:180px;height:32px}button{position:absolute;left:20px;top:80px;width:150px;height:40px}h1{position:absolute;top:140px}</style><title>HIDDEN_TITLE_SECRET</title><input aria-label="HIDDEN_ARIA_SECRET"><button onclick="document.querySelector(\'h1\').textContent=document.querySelector(\'input\').value">Save</button><h1>Pending</h1><i hidden>HIDDEN_DOM_SECRET</i>');
 const core=new JevBrowser({page,...options});
 t.after(async()=>{await core.close();await context.close();});
 return {core,page,context};
}
async function site(t,handler){const s=await httpServer(handler);t.after(()=>s.close());return s;}
const button=label=>'<button style="position:absolute;left:20px;top:20px;width:150px;height:40px" onclick="this.textContent=\'Clicked\'">'+label+'</button>';
test('native dialogs and popup tabs are explicit tool limitations without hidden metadata',async t=>{
 // Firefox's open alert can block input in another context. End each fixture before starting the next case.
 for(const [name,script,code] of [
  ['native dialog','alert("PRIVATE_NATIVE_DIALOG")','SCREEN_DIALOG_UNSUPPORTED'],
  ['popup tab','window.open("'+server.url+'")','SCREEN_POPUP_UNSUPPORTED'],
 ])await t.test(name,async t=>{
  const {core,page}=await fixture(t);await page.locator('button').evaluate((button,script)=>button.setAttribute('onclick',script),script);
  const seen=await core.screen({action:'look'});
  await assert.rejects(core.screen({action:'click',x:70,y:100,observationId:seen.observationId}),error=>{
   assert.equal(error.code,code);
   assert.equal(error.message.includes('PRIVATE_'),false);return true;
  });
 });
});
test('screen-only sessions report a native dialog or popup tab once, then recover on the same page',async t=>{
 const cases=[
  ['dialog from input','alert("PRIVATE_NATIVE_DIALOG");confirm("PRIVATE_SECOND_DIALOG");document.querySelector("h1").textContent="Resumed"','SCREEN_DIALOG_UNSUPPORTED',true],
  ['popup from input','window.open("'+server.url+'")','SCREEN_POPUP_UNSUPPORTED',true],
  ['dialog between operations','setTimeout(()=>alert("PRIVATE_LATE_DIALOG"))','SCREEN_DIALOG_UNSUPPORTED',false],
  ['popup between operations','setTimeout(()=>window.open("'+server.url+'"))','SCREEN_POPUP_UNSUPPORTED',false],
 ];
 for(const [name,script,code,immediate] of cases)await t.test(name,async t=>{
  const {core,page,context}=await fixture(t,{screenOnly:true,captureDialogs:true});
  if(immediate)await page.locator('button').evaluate((button,script)=>button.setAttribute('onclick',script),script);
  let seen=await core.screen({action:'look'});
  const check=error=>{assert.equal(error.code,code);assert.equal(error.message.includes('PRIVATE_'),false);return true;};
  if(immediate)await assert.rejects(core.screen({action:'click',x:70,y:100,observationId:seen.observationId}),check);
  else{
   // The page opens it after the operation returned, so the next screen call must report it before any input.
   seen=await core.screen({action:'click',x:70,y:100,observationId:seen.observationId});
   await Promise.all([code==='SCREEN_POPUP_UNSUPPORTED'?context.waitForEvent('page'):page.waitForEvent('dialog'),page.evaluate(script)]);
   await assert.rejects(core.screen({action:'click',x:60,y:35,observationId:seen.observationId}),check);
   assert.notEqual(await page.evaluate(()=>document.activeElement?.tagName),'INPUT','the report comes before the input');
  }
  // Reported once: later observations continue on the same selected page with no pending dialog or extra tab.
  seen=await core.screen({action:'look'});seen=await core.screen({action:'look'});
  assert.equal(context.pages().length,1);assert.equal(core.page,page);assert.equal(page.isClosed(),false);
  if(name==='dialog from input')assert.equal(await page.locator('h1').textContent(),'Resumed');
  seen=await core.screen({action:'click',x:60,y:35,observationId:seen.observationId});
  seen=await core.screen({action:'type',text:'Still usable',observationId:seen.observationId});
  assert.equal(await page.locator('input').inputValue(),'Still usable');
 });
});
test('sessions with ordinary tools keep dialogs and popup tabs for those tools',async t=>{
 const {core,page,context}=await fixture(t,{captureDialogs:true});
 await page.locator('button').evaluate(button=>button.setAttribute('onclick','window.open("'+location.href+'")'));
 const seen=await core.screen({action:'look'});
 await assert.rejects(core.screen({action:'click',x:70,y:100,observationId:seen.observationId}),{code:'SCREEN_POPUP_UNSUPPORTED'});
 assert.equal(context.pages().length,2);
 await assert.rejects(core.screen({action:'look'}),{code:'SCREEN_POPUP_UNSUPPORTED'});
 await context.pages()[1].close();
 await Promise.all([page.waitForEvent('dialog'),page.evaluate(()=>{setTimeout(()=>alert('PRIVATE_DIALOG'));})]);
 await assert.rejects(core.screen({action:'look'}),{code:'DIALOG_PENDING'});
 await executeCommand(core,parseCommand({command:'handle_dialog',accept:false}));
 await core.screen({action:'look'});
});
// With screenFollowPopups the opener stays open in the background; closing the followed tab returns observation to it.
test('screenFollowPopups observes a new tab opened by window.open or target=_blank, then returns to the opener when it closes',async t=>{
 const popupServer=await httpServer((req,res)=>{res.setHeader('content-type','text/html');res.end('<style>button{position:absolute;left:20px;top:80px;width:150px;height:40px}input{position:absolute;left:20px;top:20px;width:180px;height:32px}</style><input aria-label="popup"><button onclick="window.close()">Close</button><h1>PRIVATE_POPUP</h1>');});
 t.after(()=>popupServer.close());
 for(const [name,markup] of [
  ['window.open','<button onclick="window.open(\''+popupServer.url+'\')">Open</button>'],
  ['target=_blank','<a target="_blank" href="'+popupServer.url+'" style="position:absolute;left:20px;top:80px;width:150px;height:40px;display:block">Open</a>'],
 ])await t.test(name,async t=>{
  const {core,page,context}=await fixture(t,{screenOnly:true,screenFollowPopups:true});
  await page.locator('button').evaluate((button,markup)=>{button.outerHTML=markup;},markup);
  let seen=await core.screen({action:'look'});assert.equal(seen.pageSwitched,undefined);
  // Playwright reports a popup after its first navigation, so a slow tab may arrive after the click result; the next look reports it then.
  const popupEvent=context.waitForEvent('page');
  let opened=await core.screen({action:'click',x:70,y:100,observationId:seen.observationId});
  if(opened.pageSwitched===undefined){await popupEvent;opened=await core.screen({action:'look'});}
  assert.equal(opened.pageSwitched,'popup');assert.notEqual(opened.observationId,seen.observationId);assert.equal(opened.frames.length,1);
  assert.equal(context.pages().length,2,'the opener is kept');assert.notEqual(core.page,page);assert.equal(page.isClosed(),false);
  assert.equal(core.page.url(),popupServer.url+'/');assert.equal(JSON.stringify(opened).includes('PRIVATE_'),false);
  // The old observation cannot address the new page; the new one can.
  await assert.rejects(core.screen({action:'click',x:60,y:35,observationId:seen.observationId}),{code:'STALE_SCREEN'});
  seen=await core.screen({action:'look'});assert.equal(seen.pageSwitched,undefined,'reported once');
  seen=await core.screen({action:'click',x:60,y:35,observationId:seen.observationId});
  seen=await core.screen({action:'type',text:'In popup',observationId:seen.observationId});
  const popup=core.page;assert.equal(await popup.locator('input').inputValue(),'In popup');
  // The followed tab closes itself; the page that opened it is observed again.
  const closed=popup.waitForEvent('close');
  const result=await core.screen({action:'click',x:70,y:100,observationId:seen.observationId}).catch(error=>error);
  await closed;
  seen=result.pageSwitched==='opener'?result:await core.screen({action:'look'});
  assert.equal(seen.pageSwitched,'opener');assert.equal(core.page,page);assert.equal(context.pages().length,1);
  seen=await core.screen({action:'click',x:60,y:35,observationId:seen.observationId});
  seen=await core.screen({action:'type',text:'Back',observationId:seen.observationId});
  assert.equal(await page.locator('input').inputValue(),'Back');
 });
});
test('screenFollowPopups refuses input after a tab opened between operations, then observes that tab',async t=>{
 const {core,page,context}=await fixture(t,{screenOnly:true,screenFollowPopups:true});
 const seen=await core.screen({action:'look'});
 await Promise.all([context.waitForEvent('page'),page.evaluate(url=>{setTimeout(()=>window.open(url));},server.url)]);
 await assert.rejects(core.screen({action:'click',x:60,y:35,observationId:seen.observationId}),error=>{
  assert.equal(error.code,'STALE_SCREEN');assert.deepEqual(error.details,{pageSwitched:'popup'});return true;
 });
 assert.notEqual(await page.evaluate(()=>document.activeElement?.tagName),'INPUT','no input reached the opener');
 const look=await core.screen({action:'look'});
 assert.equal(look.pageSwitched,'popup');assert.equal(core.page.url(),server.url+'/');assert.equal(context.pages().length,2);
 assert.equal((await core.screen({action:'look'})).pageSwitched,undefined);
});
test('screenFollowPopups requires screenOnly and is a fixed launch option',async()=>{
 const context=await browser.newContext();const page=await context.newPage();
 try{assert.throws(()=>new JevBrowser({page,screenFollowPopups:true}),{code:'CONFIG'});}finally{await context.close();}
 assert.equal(parseCLI(['mcp','--screen-only','--screen-follow-popups']).options.screenFollowPopups,true);
 assert.equal(parseCLI(['mcp','--screen-only']).options.screenFollowPopups,undefined);
 assert.throws(()=>parseCLI(['mcp','--screen-follow-popups']),{code:'INVALID_ARGUMENT'});
 const base=parseCLI(['open','--screen-only']).options,follow=parseCLI(['open','--screen-only','--screen-follow-popups']).options;
 assert.notEqual(launchOptionsHash(base),launchOptionsHash(follow));
});
test('invalid screen commands cannot inject selectors or privileged keyboard chords',async t=>{
 const {core,page}=await fixture(t);assert.equal(typeof core.screen,'function');
 for(const request of [
  {action:'look',scope:'body'},{action:'look',fullPage:true},{action:'look',capture:{frames:11,intervalMs:20}},
  {action:'press',key:'F12'},{action:'press',key:'Control+l'},{action:'press',key:'Meta+v'},
  {action:'press',key:'Control+Shift+I'},{action:'press',key:'Control+u'},{action:'press',key:'Control+c'},
  {action:'type',text:'wrong',target:'input'},
 ]){
  const seen=await core.screen({action:'look'});
  await assert.rejects(core.screen({...request,...(request.action==='look'?{}:{observationId:seen.observationId})}),{code:'INVALID_ARGUMENT'});
 }
 const seen=await core.screen({action:'look'});
 await assert.rejects(core.screen({action:'click',x:421,y:20,observationId:seen.observationId}),{code:'SCREEN_COORDINATES'});
 assert.equal(await page.locator('input').inputValue(),'');
});
test('rejected screen requests send nothing and keep the latest observation usable',async t=>{
 const {core,page}=await fixture(t,{screenOnly:true,allowCommand:command=>!(command.command==='screen'&&command.request.action==='press')});
 const seen=await core.screen({action:'look'});
 for(const [request,code] of [
  [{action:'click',x:60,y:40},'INVALID_ARGUMENT'],
  [{action:'scroll',deltaX:0,deltaY:40,x:5,observationId:seen.observationId},'INVALID_ARGUMENT'],
  [{action:'click',x:421,y:20,observationId:seen.observationId},'SCREEN_COORDINATES'],
  [{action:'press',key:'Tab',observationId:seen.observationId},'ACTION_DENIED'],
  [{action:'click',x:60,y:40,observationId:'an-older-observation'},'STALE_SCREEN'],
 ])await assert.rejects(core.screen(request),{code});
 await assert.rejects(executeCommand(core,parseCommand({command:'snapshot'})),{code:'SCREEN_ONLY'});
 assert.equal(await page.evaluate(()=>document.activeElement===document.body),true);
 const next=await core.screen({action:'click',x:60,y:40,observationId:seen.observationId});
 assert.equal(next.action.outcome,'executed');assert.equal(await page.evaluate(()=>document.activeElement?.tagName),'INPUT');
});
test('screen validation names the action and field and returns the current observationId',async t=>{
 const {core}=await fixture(t);
 let seen=await core.screen({action:'look'});
 await assert.rejects(core.screen({action:'click',x:60,y:40}),error=>{
  assert.equal(error.code,'INVALID_ARGUMENT');assert.match(error.message,/click/);assert.match(error.message,/observationId/);
  assert.deepEqual(error.details,{action:'click',issues:[{path:'observationId',message:error.details.issues[0].message}],observationId:seen.observationId});
  return true;
 });
 await assert.rejects(core.screen({action:'capture',capture:{frames:2,intervalMs:20}}),error=>{
  assert.match(error.message,/action: Expected one of look, click/);assert.equal(error.details.action,undefined);return true;
 });
 await assert.rejects(core.screen({action:'scroll',observationId:seen.observationId}),error=>error.details.issues[0].path==='deltaY');
 // An omitted wheel delta is 0. wait sends no input, so it observes without an observationId.
 seen=await core.screen({action:'scroll',deltaY:40,observationId:seen.observationId});assert.equal(seen.action.outcome,'executed');
 seen=await core.screen({action:'wait',milliseconds:0});assert.equal(seen.action.outcome,'observed');
 await assert.rejects(core.screen({action:'wait'}),error=>error.details.issues[0].path==='milliseconds'&&error.details.observationId===seen.observationId);
});
test('screen emits timestamped transient frames and writes evidence without duplicating typed text',async t=>{
 const outputDir=await mkdtemp(join(root,'evidence-'));const {core,page}=await fixture(t,{outputDir});assert.equal(typeof core.screen,'function');
 let r=await core.screen({action:'look'});r=await core.screen({action:'click',x:50,y:35,observationId:r.observationId});
 r=await core.screen({action:'type',text:'PRIVATE_TYPED_VALUE',observationId:r.observationId});
 await page.evaluate(()=>document.body.animate([{background:'rgb(255,255,255)'},{background:'rgb(0,0,0)'}],{duration:1000,iterations:Infinity,direction:'alternate'}));
 r=await core.screen({action:'look',capture:{frames:4,intervalMs:40}});
 assert.equal(r.frames.length,4);assert.ok(r.frames[3].elapsedMs>=100);assert.ok(new Set(r.frames.map(f=>f.data)).size>1);
 for(const f of r.frames){assert.equal((await readFile(f.path)).subarray(1,4).toString(),'PNG');}
 await assert.rejects(core.screen({action:'press',key:'F12',observationId:r.observationId}),{code:'INVALID_ARGUMENT'});
 const logs=(await readdir(outputDir)).filter(n=>n.endsWith('.jsonl'));assert.equal(logs.length,1);
 const text=await readFile(join(outputDir,logs[0]),'utf8');assert.equal(text.includes('PRIVATE_TYPED_VALUE'),false);assert.equal(text.includes('HIDDEN_'),false);
 const rows=text.trim().split('\n').map(JSON.parse);assert.ok(rows.some(row=>row.action.kind==='type'&&row.input.textLength===19));
 assert.ok(rows.some(row=>row.action.outcome==='denied'));
});
test('the screen journal records its environment and verifiable frame digests',async t=>{
 const outputDir=await mkdtemp(join(root,'journal-'));const {core}=await fixture(t,{outputDir});
 const r=await core.screen({action:'look',capture:{frames:2,intervalMs:20}});
 const [log,...others]=(await readdir(outputDir)).filter(n=>n.endsWith('.jsonl'));assert.equal(others.length,0);
 const [header,row]=(await readFile(join(outputDir,log),'utf8')).trim().split('\n').map(JSON.parse);
 const pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
 assert.equal(header.action.kind,'header');assert.deepEqual(header.frames,[]);
 assert.equal(header.header.jevBrowser,pkg.version);assert.match(header.header.playwright,/^\d+\.\d+\.\d+/);
 assert.equal(header.header.browser.name,process.env.JEV_BROWSER??'chromium');assert.ok(header.header.browser.version);
 assert.deepEqual(header.header.viewport,{width:420,height:320});assert.equal(header.header.launch,undefined);
 assert.equal(row.frames.length,2);
 for(const [i,frame] of row.frames.entries()){
  const png=await readFile(frame.path);assert.ok(png.equals(Buffer.from(r.frames[i].data,'base64')));
  assert.equal(frame.sha256,createHash('sha256').update(png).digest('hex'));assert.deepEqual([frame.width,frame.height],[420,320]);
 }
 assert.equal('sha256' in r.frames[0],false);
});
test('journal launch evidence keeps display settings and redacts credentials, headers and paths',async t=>{
 const outputDir=await mkdtemp(join(root,'launch-'));
 const core=await JevBrowser.launch({outputDir,launchOptions:{env:{...process.env,PRIVATE_ENV:'PRIVATE_ENV_VALUE'}},storageState:{cookies:[],origins:[]},
  contextOptions:{viewport:{width:360,height:240},locale:'en-US',httpCredentials:{username:'user',password:'PRIVATE_PASSWORD'},extraHTTPHeaders:{authorization:'PRIVATE_TOKEN'}}});
 t.after(()=>core.close());
 await core.screen({action:'look'});
 const log=(await readdir(outputDir)).find(n=>n.endsWith('.jsonl'));const text=await readFile(join(outputDir,log),'utf8');
 assert.equal(text.includes('PRIVATE_'),false);
 const {launch}=JSON.parse(text.split('\n')[0]).header;
 assert.deepEqual(launch.contextOptions,{viewport:{width:360,height:240},locale:'en-US',httpCredentials:'[redacted]',extraHTTPHeaders:'[redacted]'});
 assert.deepEqual(launch.launchOptions,{env:'[redacted]'});assert.equal(launch.storageState,'[redacted]');
});
test('the journal header records when the session started, before its first action',async t=>{
 const outputDir=await mkdtemp(join(root,'started-'));const {core}=await fixture(t,{outputDir});
 const created=Date.now();
 // The header is written with the first journal row; its timestamp still reports session start.
 await new Promise(resolve=>setTimeout(resolve,30));
 await core.screen({action:'look'});
 const log=(await readdir(outputDir)).find(n=>n.endsWith('.jsonl'));
 const [header,row]=(await readFile(join(outputDir,log),'utf8')).trim().split('\n').map(JSON.parse);
 assert.equal(header.action.kind,'header');
 assert.ok(Date.parse(header.action.startedAt)<=Date.parse(row.action.startedAt),'header starts no later than the first action');
 assert.ok(Date.parse(header.action.startedAt)<=created,'header reports session creation');
});
const scrollBlocks='<style>html,body{margin:0}div{height:320px;font:40px sans-serif}</style>'+
 Array.from({length:12},(_,i)=>'<div style="background:hsl('+i*37+',70%,60%)" onclick="document.title=\'clicked-'+i+'\'">Block '+i+'</div>').join('');
test('a scroll is captured after the wheel settles and its observation authorizes the next click',async t=>{
 const {core,page}=await fixture(t);
 // A page-driven smooth scroller, as many sites use: each wheel animates the window across several frames.
 await page.setContent(scrollBlocks+'<script>let target=0;addEventListener("wheel",e=>{e.preventDefault();target=Math.min(target+Math.sign(e.deltaY)*640,document.documentElement.scrollHeight-innerHeight);'+
  'const from=scrollY,start=performance.now();const step=now=>{const p=Math.min(1,(now-start)/250);scrollTo(0,from+(target-from)*p);if(p<1)requestAnimationFrame(step);};requestAnimationFrame(step);},{passive:false});</script>');
 let seen=await core.screen({action:'look'});
 seen=await core.screen({action:'scroll',x:100,y:100,deltaY:120,observationId:seen.observationId});
 assert.equal(await page.evaluate(()=>scrollY),640,'the returned image was taken after the scroll finished');
 const settled=await page.screenshot({type:'png',scale:'css'});
 assert.ok(settled.equals(Buffer.from(seen.frames[0].data,'base64')),'the frame shows the scrolled position');
 seen=await core.screen({action:'click',x:100,y:100,observationId:seen.observationId});
 assert.equal(await page.title(),'clicked-2');assert.equal(seen.action.outcome,'executed');
});
test('native wheel scrolling returns the scrolled image and a usable observation',async t=>{
 const {core,page}=await fixture(t);await page.setContent(scrollBlocks);
 let seen=await core.screen({action:'look'});
 seen=await core.screen({action:'scroll',x:100,y:100,deltaY:640,observationId:seen.observationId});
 const y=await page.evaluate(()=>scrollY);assert.ok(y>0);
 const settled=await page.screenshot({type:'png',scale:'css'});
 assert.ok(settled.equals(Buffer.from(seen.frames[0].data,'base64')),'the frame shows the scrolled position');
 await core.screen({action:'click',x:100,y:100,observationId:seen.observationId});
 assert.equal(await page.title(),'clicked-'+Math.floor((y+100)/320));
});
test('a scroll that moves nothing still returns promptly',async t=>{
 const {core}=await fixture(t);
 let seen=await core.screen({action:'look'});
 const started=performance.now();
 seen=await core.screen({action:'scroll',deltaY:-200,observationId:seen.observationId});
 assert.ok(performance.now()-started<2_000);assert.equal(seen.action.outcome,'executed');
});
// Chromium answers Page.captureScreenshot with "Unable to capture screenshot" while a fresh page has no compositor frame yet;
// under load that can outlast one immediate retake.
test('a page that has not produced a frame yet is captured once it does, not reported as a failed capture',async t=>{
 const {core,page}=await fixture(t);let refusals=3;const screenshot=page.screenshot.bind(page);
 page.screenshot=async(...args)=>{if(refusals>0){refusals--;throw new Error('page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot');}return screenshot(...args);};
 let seen=await core.screen({action:'look'});
 assert.equal(refusals,0);assert.equal(seen.frames.length,1);assert.equal(seen.action.outcome,'observed');
 refusals=2;
 seen=await core.screen({action:'scroll',deltaY:-200,observationId:seen.observationId});assert.equal(seen.action.outcome,'executed');
 // A refusal that never ends is bounded by the operation budget and named as a timeout, not an unknown failure.
 refusals=Infinity;
 await assert.rejects(core.screen({action:'look'},{timeoutMs:600}),error=>{assert.equal(error.code,'SCREEN_FAILED');assert.equal(error.details.reason,'timeout');return true;});
});
// Some frameworks call history.replaceState or pushState with the current URL on scroll: here on every scroll event and once more after it settles.
const historyOnScroll=method=>scrollBlocks+'<script>let idle;const update=()=>history.'+method+'(history.state,"",location.href);'+
 'addEventListener("scroll",()=>{update();clearTimeout(idle);idle=setTimeout(update,150);});</script>';
for(const method of ['replaceState','pushState'])test('a same-URL history.'+method+' on scroll keeps the scroll observation usable',async t=>{
 const {core,page}=await fixture(t);
 const s=await site(t,(req,res)=>{res.setHeader('content-type','text/html');res.end(historyOnScroll(method));});
 await page.goto(s.url);
 let seen=await core.screen({action:'look'});
 seen=await core.screen({action:'scroll',x:100,y:100,deltaY:640,observationId:seen.observationId});
 const y=await page.evaluate(()=>scrollY);assert.ok(y>0);const nav=seen.navigated;
 await new Promise(resolve=>setTimeout(resolve,300));
 const settled=await page.screenshot({type:'png',scale:'css'});
 assert.ok(settled.equals(Buffer.from(seen.frames[0].data,'base64')),'the frame shows the scrolled position');
 seen=await core.screen({action:'click',x:100,y:100,observationId:seen.observationId});
 assert.equal(await page.title(),'clicked-'+Math.floor((y+100)/320));assert.equal(seen.action.outcome,'executed');assert.equal(nav,false);
 // A same-URL history update between actions does not invalidate the observation either.
 await page.evaluate(m=>history[m](history.state,'',location.href),method);
 seen=await core.screen({action:'move',x:5,y:5,observationId:seen.observationId});assert.equal(seen.action.outcome,'executed');
});
test('a same-URL history update during capture neither retakes nor stales the returned observation',async t=>{
 const {core,page}=await fixture(t);let updates=0;const screenshot=page.screenshot.bind(page);
 const s=await site(t,(req,res)=>{res.setHeader('content-type','text/html');res.end(button('Start'));});
 await page.goto(s.url);
 page.screenshot=async(...args)=>{updates++;await Promise.all([page.waitForEvent('framenavigated'),page.evaluate(()=>history.replaceState(history.state,'',location.href))]);return screenshot(...args);};
 let seen=await core.screen({action:'look'});
 seen=await core.screen({action:'click',x:60,y:40,observationId:seen.observationId,capture:{frames:2,intervalMs:20}});
 assert.equal(seen.navigated,false);assert.equal(seen.frames.length,2);assert.equal(updates,3,'no capture was retaken');
 await core.screen({action:'move',x:5,y:5,observationId:seen.observationId});
 assert.equal(await page.locator('button').textContent(),'Clicked');
});
test('history updates that change the URL and cross-document reloads still invalidate the observation',async t=>{
 const {core,page}=await fixture(t);
 const s=await site(t,(req,res)=>{res.setHeader('content-type','text/html');res.end(scrollBlocks);});
 await page.goto(s.url);
 let seen=await core.screen({action:'look'});
 await page.evaluate(()=>history.pushState(null,'','/other'));
 await assert.rejects(core.screen({action:'move',x:5,y:5,observationId:seen.observationId}),{code:'STALE_SCREEN'});
 seen=await core.screen({action:'look'});
 await page.evaluate(()=>history.replaceState(null,'','/third'));
 await assert.rejects(core.screen({action:'move',x:5,y:5,observationId:seen.observationId}),{code:'STALE_SCREEN'});
 // A reload keeps the URL but replaces the document.
 seen=await core.screen({action:'look'});await page.reload();
 await assert.rejects(core.screen({action:'move',x:5,y:5,observationId:seen.observationId}),{code:'STALE_SCREEN'});
 seen=await core.screen({action:'look'});await page.goto(new URL('/fourth',s.url).href);
 await assert.rejects(core.screen({action:'move',x:5,y:5,observationId:seen.observationId}),{code:'STALE_SCREEN'});
});
