import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {JevBrowser} from '../dist/index.js';
import {parseCommand,executeCommand} from '../dist/commands.js';
import {fixtureBrowser,httpServer} from './helpers.mjs';
let browser,server;
before(async()=>{
 browser=await fixtureBrowser();
 server=await httpServer((req,res)=>{res.setHeader('content-type','text/html');res.end('<p>Visible page</p><input aria-label="HIDDEN_ARIA_SECRET"><script>document.title="HIDDEN_TITLE_SECRET"</script>');});
});
after(async()=>{await server?.close();await browser?.close();});
async function fixture(t,options={}){
 const context=await browser.newContext({viewport:{width:420,height:320},deviceScaleFactor:2});
 const page=await context.newPage();
 await page.setContent('<style>input{position:absolute;left:20px;top:20px;width:180px;height:32px}button{position:absolute;left:20px;top:80px;width:150px;height:40px}h1{position:absolute;top:140px}</style><title>HIDDEN_TITLE_SECRET</title><input aria-label="HIDDEN_ARIA_SECRET"><button onclick="document.querySelector(\'h1\').textContent=document.querySelector(\'input\').value">Save</button><h1>Pending</h1><i hidden>HIDDEN_DOM_SECRET</i>');
 const core=new JevBrowser({page,...options});
 t.after(async()=>{await core.close();await context.close();});
 return {core,page,context};
}
test('screen uses visible pixels and focused coordinate input without model or DOM metadata',async t=>{
 const {core,page}=await fixture(t,{engine:{decide(){throw new Error('Screen must not call a model');}}});
 assert.equal(typeof core.screen,'function','screen API must exist');
 let r=await core.screen({action:'look'});
 assert.deepEqual(r.viewport,{width:420,height:320});
 const png=Buffer.from(r.frames[0].data,'base64');assert.equal(png.readUInt32BE(16),420);assert.equal(png.readUInt32BE(20),320);
 assert.equal(JSON.stringify(r).includes('HIDDEN_'),false);
 r=await core.screen({action:'click',x:60,y:40,observationId:r.observationId});
 r=await core.screen({action:'type',text:'Visible result',observationId:r.observationId});
 r=await core.screen({action:'click',x:70,y:100,observationId:r.observationId});
 assert.equal(await page.locator('h1').textContent(),'Visible result');
 assert.equal(r.action.outcome,'executed');assert.equal(r.frames.length,1);
 assert.ok(r.action.durationMs>=0);assert.ok(Date.parse(r.frames[0].capturedAt)>=Date.parse(r.action.startedAt));
 assert.equal(JSON.stringify(r).includes('HIDDEN_'),false);
 await core.close();assert.equal(page.isClosed(),false);
});
test('old screenshots, navigation and resized viewports cannot authorize a later input',async t=>{
 const {core,page}=await fixture(t);assert.equal(typeof core.screen,'function');
 const first=await core.screen({action:'look'});await core.screen({action:'look'});
 await assert.rejects(core.screen({action:'click',x:70,y:100,observationId:first.observationId}),{code:'STALE_SCREEN'});
 const beforeNav=await core.screen({action:'look'});await page.goto(server.url);
 await assert.rejects(core.screen({action:'type',text:'wrong',observationId:beforeNav.observationId}),{code:'STALE_SCREEN'});
 const beforeResize=await core.screen({action:'look'});await page.setViewportSize({width:400,height:300});
 await assert.rejects(core.screen({action:'click',x:1,y:1,observationId:beforeResize.observationId}),{code:'STALE_SCREEN'});
 assert.equal(await page.locator('input').inputValue(),'');
});
test('screen checks the existing command policy and rechecks freshness after authorization',async t=>{
 let core,page,release;
 const f=await fixture(t,{allowCommand:async command=>{if(command.command==='screen'&&command.request.action==='click'){await new Promise(r=>release=r);}return true;}});core=f.core;page=f.page;
 assert.equal(typeof core.screen,'function');const seen=await core.screen({action:'look'});
 const pending=core.screen({action:'click',x:70,y:100,observationId:seen.observationId});
 while(!release)await new Promise(r=>setTimeout(r,1));
 await page.goto(server.url);release();
 await assert.rejects(pending,{code:'STALE_SCREEN'});
 const denied=await fixture(t,{allowCommand:command=>command.command!=='screen'});
 await assert.rejects(denied.core.screen({action:'look'}),{code:'ACTION_DENIED'});
});
test('only a main-frame navigation invalidates the viewport observation',async t=>{
 const {core,page}=await fixture(t);
 await page.setContent('<iframe src="'+server.url+'"></iframe><button style="position:absolute;left:20px;top:20px;width:100px;height:40px" onclick="this.textContent=\'Clicked\'">Unchanged</button>');
 let seen=await core.screen({action:'look'});
 // Subframe content changes like other page content; it does not replace the observed document.
 await page.frames().find(frame=>frame!==page.mainFrame()).goto(server.url+'/changed');
 seen=await core.screen({action:'click',x:50,y:35,observationId:seen.observationId});
 assert.equal(await page.locator('button').textContent(),'Clicked');assert.equal(seen.navigated,false);
 await page.evaluate(()=>{location.hash='same-document';});
 await assert.rejects(core.screen({action:'move',x:5,y:5,observationId:seen.observationId}),{code:'STALE_SCREEN'});
});
async function site(t,handler){const s=await httpServer(handler);t.after(()=>s.close());return s;}
const button=label=>'<button style="position:absolute;left:20px;top:20px;width:150px;height:40px" onclick="this.textContent=\'Clicked\'">'+label+'</button>';
test('a navigation started by an input settles into a fresh image instead of a stale capture',async t=>{
 const {core,page}=await fixture(t);
 const s=await site(t,(req,res)=>{res.setHeader('content-type','text/html');
  if(req.url==='/next'){setTimeout(()=>res.end(button('Next page')),50);return;}
  res.end('<a href="/next" style="position:absolute;left:20px;top:20px;width:150px;height:40px;display:block">Go next</a>');});
 await page.goto(s.url);
 let seen=await core.screen({action:'look'});
 seen=await core.screen({action:'click',x:60,y:40,observationId:seen.observationId});
 assert.equal(seen.navigated,true);assert.equal(seen.action.outcome,'executed');assert.equal(new URL(page.url()).pathname,'/next');
 await core.screen({action:'click',x:60,y:40,observationId:seen.observationId});
 assert.equal(await page.locator('button').textContent(),'Clicked');
});
test('a navigation body reported before its commit still settles into the new document',async t=>{
 const {core,page}=await fixture(t);
 const s=await site(t,(req,res)=>{res.setHeader('content-type','text/html');
  if(req.url==='/next'){setTimeout(()=>res.end(button('Next page')),50);return;}
  res.end('<a href="/next" style="position:absolute;left:20px;top:20px;width:150px;height:40px;display:block">Go next</a>');});
 // Firefox can report requestfinished before the main-frame commit; delaying framenavigated reproduces that order on every engine.
 const on=page.on.bind(page);page.on=(event,listener)=>on(event,event==='framenavigated'?frame=>setTimeout(()=>listener(frame),150):listener);
 await page.goto(s.url);
 let seen=await core.screen({action:'look'});
 seen=await core.screen({action:'click',x:60,y:40,observationId:seen.observationId});
 assert.equal(seen.navigated,true);assert.equal(new URL(page.url()).pathname,'/next');
 await core.screen({action:'click',x:60,y:40,observationId:seen.observationId});
 assert.equal(await page.locator('button').textContent(),'Clicked');
});
test('look waits for a pending main-frame navigation and observes the new document',async t=>{
 const {core,page}=await fixture(t);let requested,respond;const navigation=new Promise(resolve=>{requested=resolve;});
 const s=await site(t,(req,res)=>{res.setHeader('content-type','text/html');
  if(req.url==='/next'){respond=()=>res.end(button('Next page'));requested();return;}
  res.end('<p>Start</p>');});
 await page.goto(s.url);await core.screen({action:'look'});
 await page.evaluate(()=>{location.href='/next';});await navigation;
 const pending=core.screen({action:'look'});respond();
 const seen=await pending;assert.equal(seen.navigated,true);
 await core.screen({action:'click',x:60,y:40,observationId:seen.observationId});
 assert.equal(await page.locator('button').textContent(),'Clicked');
});
test('navigations that keep interrupting the retake return STALE_SCREEN, not a capture failure',async t=>{
 const {core,page}=await fixture(t);let interrupts=0;const screenshot=page.screenshot.bind(page);
 // Each hooked screenshot starts after a real main-frame same-document navigation; engines throttle unbounded History API streams.
 page.screenshot=async(...args)=>{if(interrupts>0){interrupts--;await Promise.all([page.waitForEvent('framenavigated'),page.evaluate(()=>{location.hash='n'+Math.random();})]);}return screenshot(...args);};
 await page.setContent(button('Start'));
 let seen=await core.screen({action:'look'});interrupts=2;
 await assert.rejects(core.screen({action:'click',x:60,y:40,observationId:seen.observationId}),error=>{assert.equal(error.code,'STALE_SCREEN');return true;});
 assert.equal(await page.locator('button').textContent(),'Clicked');assert.equal(interrupts,0);
 interrupts=2;await assert.rejects(core.screen({action:'look'}),error=>{assert.equal(error.code,'STALE_SCREEN');return true;});
 seen=await core.screen({action:'look'});assert.equal(seen.navigated,false);assert.equal(seen.frames.length,1);
});
test('an input navigation that ends without a document does not hold the capture',async t=>{
 const {core,page}=await fixture(t);
 const s=await site(t,(req,res)=>{if(req.url==='/empty'){setTimeout(()=>{res.statusCode=204;res.end();},100);return;}
  res.setHeader('content-type','text/html');res.end('<a href="/empty" style="position:absolute;left:20px;top:20px;width:150px;height:40px;display:block">Nothing</a>');});
 await page.goto(s.url);
 const seen=await core.screen({action:'look'}),started=performance.now();
 const r=await core.screen({action:'click',x:60,y:40,observationId:seen.observationId});
 assert.equal(r.navigated,false);assert.equal(new URL(page.url()).pathname,'/');assert.ok(performance.now()-started<3000,'a 204 navigation must not wait for the settle budget');
});
test('failed captures report a reason, and history actions recover without an observationId only then',async t=>{
 const {core,page}=await fixture(t);let fontRequested;const font=new Promise(resolve=>{fontRequested=resolve;});
 const s=await site(t,(req,res)=>{if(req.url==='/held.woff2'){fontRequested();return;}res.setHeader('content-type','text/html');res.end(button('Ready'));});
 await page.goto(s.url);
 let seen=await core.screen({action:'look'});
 await assert.rejects(core.screen({action:'reload'}),error=>error.code==='INVALID_ARGUMENT'&&error.details.issues[0].path==='observationId'&&error.details.observationId===seen.observationId);
 // Playwright screenshots wait for fonts, so a held font makes the capture fail for a known reason.
 await page.evaluate(url=>{const face=new FontFace('held',`url("${url}/held.woff2")`);document.fonts.add(face);document.body.style.fontFamily='held';void face.load().catch(()=>{});},s.url);
 await font;
 await assert.rejects(core.screen({action:'look'},{timeoutMs:1000}),error=>{
  assert.equal(error.code,'SCREEN_FAILED');assert.deepEqual(error.details,{reason:'timeout'});assert.match(error.message,/timeout/);return true;
 });
 await assert.rejects(core.screen({action:'reload',observationId:seen.observationId}),error=>error.code==='STALE_SCREEN'&&/omit observationId/.test(error.message));
 seen=await core.screen({action:'reload'});
 assert.equal(seen.action.outcome,'executed');assert.equal(seen.navigated,true);
 await core.screen({action:'click',x:60,y:40,observationId:seen.observationId});
 assert.equal(await page.locator('button').textContent(),'Clicked');
 await page.close();
 await assert.rejects(core.screen({action:'look'}),error=>error.code==='SCREEN_FAILED'&&error.details.reason==='page-closed');
});
test('a crashed page is reported as the capture failure reason without suggesting history recovery',{skip:(process.env.JEV_BROWSER??'chromium')!=='chromium'},async t=>{
 const {core,page}=await fixture(t);await core.screen({action:'look'});
 const crashed=page.waitForEvent('crash');const cdp=await page.context().newCDPSession(page);cdp.send('Page.crash').catch(()=>{});await crashed;
 await assert.rejects(core.screen({action:'look'}),error=>{
  assert.equal(error.code,'SCREEN_FAILED');assert.deepEqual(error.details,{reason:'page-crashed'});assert.equal(/reload/.test(error.message),false);return true;
 });
});
for(const screenOnly of [false,true])test('a native dialog that interrupts a capture is reported as its reason'+(screenOnly?', then dismissed in screen-only sessions':''),async t=>{
 const {core,page}=await fixture(t,{screenOnly});let fontRequested;const font=new Promise(resolve=>{fontRequested=resolve;});
 const s=await site(t,(req,res)=>{if(req.url==='/held.woff2'){fontRequested(res);return;}res.setHeader('content-type','text/html');res.end('<p>Visible</p>');});
 await page.goto(s.url);
 await page.evaluate(url=>{const face=new FontFace('held',`url("${url}/held.woff2")`);document.fonts.add(face);document.body.style.fontFamily='held';void face.load().catch(()=>{});},s.url);
 const held=await font;
 // The dialog opens once the capture's screenshot has started, never before the operation's own pre-checks.
 const screenshot=page.screenshot.bind(page);let opened=false;
 page.screenshot=options=>{const shot=screenshot(options);if(!opened){opened=true;void page.evaluate(()=>{setTimeout(()=>alert('PRIVATE_DIALOG'));});}return shot;};
 const error=await core.screen({action:'look'},{timeoutMs:1000}).catch(error=>error);
 assert.equal(error.code,'SCREEN_FAILED');assert.deepEqual(error.details,{reason:'dialog'});assert.equal(error.message.includes('PRIVATE_'),false);
 if(screenOnly){held.statusCode=404;held.end();assert.equal((await core.screen({action:'look'})).frames.length,1);}
});
// Playwright's screenshot timeout and the operation budget expire together; either may fire first. A dialog that opened
// during the capture is the reason it failed, so the capture is not retaken and the dialog is reported once in one shape.
test('a capture timeout while a dialog is open reports the dialog once, whichever timer fires first',async t=>{
 for(const screenOnly of [false,true])await t.test(screenOnly?'screen-only':'with dialog tools',async t=>{
  const {core,page}=await fixture(t,{screenOnly});
  const screenshot=page.screenshot.bind(page);let calls=0;
  page.screenshot=async options=>{
   calls++;if(calls>1)return screenshot(options);
   const shown=page.waitForEvent('dialog');await page.evaluate(()=>{setTimeout(()=>alert('PRIVATE_DIALOG'));});await shown;
   throw Object.assign(new Error('page.screenshot: Timeout exceeded.'),{name:'TimeoutError'});
  };
  const error=await core.screen({action:'look'}).catch(error=>error);
  assert.equal(error.code,'SCREEN_FAILED');assert.deepEqual(error.details,{reason:'dialog'});assert.equal(error.message.includes('PRIVATE_'),false);
  assert.equal(calls,1,'the capture is not retaken');
  if(screenOnly){assert.equal((await core.screen({action:'look'})).frames.length,1);assert.equal(calls,2);}
  else await assert.rejects(core.screen({action:'look'}),{code:'DIALOG_PENDING'});
 });
});
// A screenshot can also complete while a dialog that opened during the capture is still open.
test('a dialog that opens while a screen-only capture completes fails that capture with reason dialog, then is dismissed',async t=>{
 const {core,page}=await fixture(t,{screenOnly:true});
 const screenshot=page.screenshot.bind(page);let calls=0;
 page.screenshot=async options=>{
  const shot=await screenshot(options);calls++;
  if(calls===1){const shown=page.waitForEvent('dialog');await page.evaluate(()=>{setTimeout(()=>alert('PRIVATE_DIALOG'));});await shown;}
  return shot;
 };
 const error=await core.screen({action:'look'}).catch(error=>error);
 assert.equal(error.code,'SCREEN_FAILED');assert.deepEqual(error.details,{reason:'dialog'});assert.equal(error.message.includes('PRIVATE_'),false);
 assert.equal(calls,1,'the capture is not retaken');
 assert.equal((await core.screen({action:'look'})).frames.length,1);
});
test('screen mode rejects ordinary dispatcher commands and does not change normal mode',async t=>{
 const {core}=await fixture(t,{screenOnly:true});
 assert.equal(core.screenOnly,true);
 for(const request of [{command:'snapshot'},{command:'goto',url:server.url},{command:'network_requests'},{command:'evaluate',function:'()=>document.title'},{command:'take_screenshot',fullPage:true}]){
  await assert.rejects(executeCommand(core,parseCommand(request)),{code:'SCREEN_ONLY'});
 }
 assert.throws(()=>{core.screenOnly=false;},TypeError);
 const normal=await fixture(t);assert.equal(normal.core.screenOnly,false);
 assert.ok((await executeCommand(normal.core,parseCommand({command:'snapshot'}))).elements.length>0);
});
test('cancellation during typing stops dispatching remaining characters without replay',async t=>{
 const {core,page}=await fixture(t);const abort=new AbortController();
 await page.exposeFunction('interruptScreenTyping',()=>abort.abort());
 await page.locator('input').evaluate(input=>input.addEventListener('input',()=>{void window.interruptScreenTyping();},{once:true}));
 let seen=await core.screen({action:'look'});seen=await core.screen({action:'click',x:50,y:35,observationId:seen.observationId});
 await assert.rejects(core.screen({action:'type',text:'x'.repeat(300),observationId:seen.observationId},{signal:abort.signal}),{code:'SCREEN_INTERRUPTED'});
 const actual=await page.locator('input').inputValue();assert.ok(actual.length>0&&actual.length<300);
});
