import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectCanvas } from '../dist/index.js';
import { fixtureBrowser } from './helpers.mjs';

async function fixture(t, content) {
  const browser = await fixtureBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(content);
  return page;
}

const pair = `<canvas id="large" width="400" height="200" style="width:400px;height:200px"></canvas>
<canvas id="small" width="80" height="80" style="width:80px;height:80px"></canvas>
<script>
for (const [id,color] of [['large','blue'],['small','red']]) {
  const c=document.getElementById(id),ctx=c.getContext('2d');
  ctx.fillStyle=color;ctx.fillRect(0,0,c.width,c.height);
}
</script>`;

function afterFirstProbe(page, change) {
  const evaluate = page.evaluate.bind(page);
  let done = false;
  page.evaluate = async (...args) => {
    const result = await evaluate(...args);
    if (!done && result?.found === true && result?.canvas && 'visual' in result) {
      done = true;
      await evaluate(change);
    }
    return result;
  };
  return () => done;
}

async function pairFacts(page) {
  return page.evaluate(() => {
    const a=document.getElementById('large'),b=document.getElementById('small');
    return { large:[a.width,a.height],small:[b.width,b.height],smallPixel:[...b.getContext('2d').getImageData(0,0,1,1).data] };
  });
}

test('canvas inspection retains the initial element through ordinary DOM reorder before motion and bottleneck (#261)', async t => {
  const page = await fixture(t,pair);
  const changed = afterFirstProbe(page,()=>document.body.prepend(document.getElementById('small')));
  const result=await inspectCanvas(page,{motionWindowMs:120,checkBottleneck:true});
  assert.equal(changed(),true);
  assert.deepEqual(await pairFacts(page),{large:[400,200],small:[80,80],smallPixel:[255,0,0,255]});
  assert.equal(result.canvas.width,400);
  assert.equal(result.visual.dominantColor,'rgb(0,0,255)');
  assert.equal(result.motion.animated,false);
  assert.equal(result.motion.changedPixelRatio,0);
  assert.ok(result.motion.fps>0);
});

test('replacing an explicitly selected canvas does not measure, resize, or restore the replacement (#261)', async t => {
  const page=await fixture(t,pair);
  const changed=afterFirstProbe(page,()=>{
    const old=document.getElementById('large'),replacement=document.createElement('canvas');
    replacement.id=old.id;replacement.width=100;replacement.height=90;
    replacement.style.width='100px';replacement.style.height='90px';
    const ctx=replacement.getContext('2d');ctx.fillStyle='lime';ctx.fillRect(0,0,100,90);
    old.replaceWith(replacement);
  });
  const result=await inspectCanvas(page,{selector:'#large',motionWindowMs:120,checkBottleneck:true,orbitSweep:true});
  assert.equal(changed(),true);
  const replacement=await page.evaluate(()=>{
    const c=document.getElementById('large');return {dims:[c.width,c.height],pixel:[...c.getContext('2d').getImageData(0,0,1,1).data]};
  });
  assert.deepEqual(replacement,{dims:[100,90],pixel:[0,255,0,255]});
  assert.equal(result.bottleneck.verdict,'inconclusive');
  assert.equal(result.motion,undefined);
  assert.ok(!result.orbitSweep?.length);
});

test('canvas restoration keeps the original target after DOM reorder triggered by the actual resolution intervention (#261)', async t => {
  const page=await fixture(t,pair);
  await page.evaluate(()=>{
    const a=document.getElementById('large');
    globalThis.intervention=false;
    const observer=new MutationObserver(()=>{
      if(a.width===200&&a.height===100){
        globalThis.intervention=true;
        document.body.prepend(document.getElementById('small'));
        observer.disconnect();
      }
    });
    observer.observe(a,{attributes:true,attributeFilter:['width','height']});
  });
  await inspectCanvas(page,{motionWindowMs:120,checkBottleneck:true});
  assert.equal(await page.evaluate(()=>globalThis.intervention),true);
  assert.deepEqual(await pairFacts(page),{large:[400,200],small:[80,80],smallPixel:[255,0,0,255]});
});

test('resolution trial rejects a stale baseline and does not overwrite an app resize (#261)', async t => {
  const page=await fixture(t,pair);
  const changed=afterFirstProbe(page,()=>{
    const a=document.getElementById('large');a.width=500;a.height=250;
  });
  const staleBaseline=await inspectCanvas(page,{selector:'#large',motionWindowMs:120,checkBottleneck:true});
  assert.equal(changed(),true);
  assert.equal(staleBaseline.motion,undefined);
  assert.equal(staleBaseline.bottleneck.verdict,'inconclusive');
  assert.deepEqual((await pairFacts(page)).large,[500,250]);

  await page.evaluate(()=>{
    const a=document.getElementById('large');
    globalThis.appResize=false;
    const observer=new MutationObserver(()=>{
      if(a.width===250&&a.height===125){
        globalThis.appResize=true;
        a.width=320;a.height=180;
        observer.disconnect();
      }
    });
    observer.observe(a,{attributes:true,attributeFilter:['width','height']});
  });
  const result=await inspectCanvas(page,{selector:'#large',motionWindowMs:120,checkBottleneck:true});
  assert.equal(await page.evaluate(()=>globalThis.appResize),true);
  assert.deepEqual((await pairFacts(page)).large,[320,180]);
  assert.equal(result.bottleneck.verdict,'inconclusive');
});

test('canvas below trial size is not rewritten and normal read-only probe does not request source context (#260/#261)', async t => {
  const page=await fixture(t,`<canvas id="tiny" width="48" height="48"></canvas>
<script>
const c=document.getElementById('tiny'),ctx=c.getContext('2d');ctx.fillStyle='red';ctx.fillRect(0,0,48,48);
globalThis.sourceContextCalls=0;globalThis.sourceDimensionWrites=0;
const original=HTMLCanvasElement.prototype.getContext;
HTMLCanvasElement.prototype.getContext=function(...args){if(this===c)globalThis.sourceContextCalls++;return original.apply(this,args)};
new MutationObserver(records=>globalThis.sourceDimensionWrites+=records.length).observe(c,{attributes:true,attributeFilter:['width','height']});
globalThis.observeTiny=()=>({dims:[c.width,c.height],pixel:[...ctx.getImageData(0,0,1,1).data],sourceContextCalls:globalThis.sourceContextCalls,sourceDimensionWrites:globalThis.sourceDimensionWrites});
</script>`);
  const result=await inspectCanvas(page,{selector:'#tiny',motionWindowMs:120,checkBottleneck:true});
  assert.equal(result.bottleneck.verdict,'inconclusive');
  assert.deepEqual(await page.evaluate(()=>globalThis.observeTiny()),{dims:[48,48],pixel:[255,0,0,255],sourceContextCalls:0,sourceDimensionWrites:0});
});

test('responsive resolution change during baseline is not animation or a comparable bottleneck trial (#261)', async t => {
  const page = await fixture(t,pair);
  await page.evaluate(()=>{
    const canvas=document.getElementById('large');
    globalThis.observedSizes=[];
    const raf=requestAnimationFrame.bind(window);
    window.requestAnimationFrame=callback=>raf(time=>{
      if(globalThis.observedSizes.length===1){canvas.width=500;canvas.height=250;}
      globalThis.observedSizes.push([canvas.width,canvas.height]);
      callback(time);
    });
  });
  const result=await inspectCanvas(page,{selector:'#large',motionWindowMs:120,checkBottleneck:true});
  assert.deepEqual((await pairFacts(page)).large,[500,250]);
  assert.deepEqual(await page.evaluate(()=>globalThis.observedSizes.slice(0,2)),[[400,200],[500,250]]);
  assert.equal(result.motion,undefined);
  assert.equal(result.bottleneck.verdict,'inconclusive');
});

test('orbit sweep does not press a replacement after moving to the original target (#261)', async t => {
  const page=await fixture(t,pair);
  const move=page.mouse.move.bind(page.mouse);
  let replaced=false;
  page.mouse.move=async(...args)=>{
    await move(...args);
    if(replaced)return;
    replaced=true;
    await page.evaluate(()=>{
      const old=document.getElementById('large'),next=document.createElement('canvas');
      next.id=old.id;next.width=old.width;next.height=old.height;next.style.cssText=old.style.cssText;
      next.addEventListener('pointerdown',()=>{next.dataset.pressed='yes'});
      old.replaceWith(next);
    });
  };
  const result=await inspectCanvas(page,{selector:'#large',motionWindowMs:120,orbitSweep:true});
  assert.equal(replaced,true);
  assert.equal(await page.locator('#large').getAttribute('data-pressed'),null);
  assert.deepEqual(result.orbitSweep,[]);
});

test('a newer size after baseline completion is preserved without an incomparable trial (#261)', async t => {
  const page=await fixture(t,pair);
  const evaluate=page.evaluate.bind(page);
  let probes=0;
  page.evaluate=async(...args)=>{
    const value=await evaluate(...args);
    if(value?.found===true && value?.canvas && ++probes===2) {
      await evaluate(()=>{const canvas=document.getElementById('large');canvas.width=500;canvas.height=250;});
    }
    return value;
  };
  const result=await inspectCanvas(page,{selector:'#large',motionWindowMs:120,checkBottleneck:true});
  assert.equal(probes,2);
  assert.deepEqual((await pairFacts(page)).large,[500,250]);
  assert.equal(result.bottleneck.verdict,'inconclusive');
});

test('orbit sweep releases its press and stops if the canvas is replaced on pointerdown (#261)', async t => {
  const page=await fixture(t,pair);
  await page.evaluate(()=>{
    const old=document.getElementById('large');
    old.addEventListener('pointerdown',()=>{
      const next=document.createElement('canvas');next.id=old.id;next.width=old.width;next.height=old.height;next.style.cssText=old.style.cssText;
      old.replaceWith(next);
      next.dataset.replacement='yes';
    },{once:true});
  });
  const move=page.mouse.move.bind(page.mouse),up=page.mouse.up.bind(page.mouse);
  let moves=0,releases=0;
  page.mouse.move=async(...args)=>{moves++;await move(...args)};
  page.mouse.up=async(...args)=>{releases++;await up(...args)};
  const result=await inspectCanvas(page,{selector:'#large',motionWindowMs:120,orbitSweep:true});
  assert.equal(await page.locator('#large').getAttribute('data-replacement'),'yes');
  assert.equal(moves,1);
  assert.equal(releases,1);
  assert.deepEqual(result.orbitSweep,[]);
});
