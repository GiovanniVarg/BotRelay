import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createServer} from 'vite';
import {chromium} from 'playwright';
const enabled=process.env.RELAY_BROWSER_LIVE==='1';
const date='2026-11-16T12:00:00Z',a='10000000-0000-4000-8000-000000000001',b='10000000-0000-4000-8000-000000000002',c='10000000-0000-4000-8000-000000000003',pc='10000000-0000-4000-8000-000000000004';
const bot=(id:string,name:string)=>({id,name,role:'Builder',initials:name[0],color:'#657e70',instructions:'',memory:'',routeMode:'auto',model:'',mode:'agent',workspace:'C:\\fixture',pinned:false,unread:false,lastMessage:'',createdAt:date,updatedAt:date});
const agents=[bot(a,'Mira'),bot(b,'Worker')],conversation={id:c,agentId:a,title:'Connected fixture',createdAt:date,updatedAt:date};
const account=(accountId:string,name:string)=>({id:'claude',accountId,accountName:name,isDefault:accountId==='default-claude',profileGeneration:'fixture',connectionScope:accountId,installed:true,authenticated:true,authMode:'subscription',accountLabel:name+'@example.test',plan:'Fixture',models:[{id:'fixture',name:'Fixture model',verified:true,inputModalities:['text','image']}],billing:{confirmed:true,mode:'included',automaticRouting:true,allowanceNote:''},modelPreferences:{defaultModel:'fixture',allowedModels:['fixture']}});
test('mounted connected chat sends real assignment contracts and account/network controls fit both themes',{skip:!enabled,timeout:120000},async()=>{
 const vite=await createServer({cacheDir:resolve('.data-ui-preview/connected-ui/current-vite'),server:{port:0,host:'127.0.0.1'},logLevel:'error'});await vite.listen();const browser=await chromium.launch({headless:true,channel:process.env.RELAY_TEST_BROWSER_CHANNEL||'chrome'});
 try{for(const theme of ['light','dark']){const context=await browser.newContext({viewport:{width:1440,height:1000}}),page=await context.newPage(),errors:string[]=[],unexpected:string[]=[],calls:any[]=[],assignments:any[]=[];let messages:any[]=[],trustGranted=false;
 const accounts=[account('default-claude','Personal'),account('10000000-0000-4000-8000-000000000005','Work')];
 await page.addInitScript(({a,theme})=>{localStorage.setItem('relay.agent',a);localStorage.setItem('relay.advanced','false');localStorage.setItem('relay.appearance',theme);(window as any).__name=(v:unknown)=>v;(window as any).EventSource=class{close(){} addEventListener(){} removeEventListener(){}};},{a,theme});page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/api/**',async route=>{const req=route.request(),u=new URL(req.url()),path=u.pathname.slice(4),method=req.method();let value:any,status=200;const body=req.postData()?req.postDataJSON():undefined;calls.push({path,method,body});
 if(path==='/bootstrap')value={csrfToken:'synthetic-csrf',version:'fixture',homeDirectory:'C:\\fixture',agents,conversations:[conversation],rooms:[],providers:[accounts[0]],accounts,computers:[{id:pc,name:'Render PC',platform:'win32',online:true,ready:true,modelCount:1}],settings:{appearance:theme,maxRunSeconds:60,maxModelCalls:3}};
 else if(path==='/agents/'+a)value={agent:agents[0],conversations:[conversation],files:[],telegram:{configured:false,enabled:false,running:false}};
 else if(path==='/conversations/'+c)value={conversation,messages,runs:[]};
 else if(path==='/conversations/'+c+'/attachments')value=[];
 else if(path==='/accounts'&&method==='GET')value={accounts};
 else if(/^\/accounts\/[^/]+\/models$/.test(path)){const current=accounts.find(a=>path.includes(a.accountId))!;value={provider:'claude',accountId:current.accountId,connectionScope:current.connectionScope,revision:'fixture-revision',observedAt:date,total:1,items:current.models,nextCursor:null};}
 else if(/^\/accounts\/[^/]+\/login$/.test(path))value={message:'Use the isolated official sign-in flow.',url:'https://claude.ai/login'};
 else if(path==='/assignments'&&method==='POST'){const assignment={id:crypto.randomUUID(),requestId:body.requestId,source:body.source,agentId:b,taskId:crypto.randomUUID(),capsuleId:crypto.randomUUID(),createdAt:date,botName:'Worker',state:'done',active:false,hasResult:true};assignments.push(assignment);const message={id:crypto.randomUUID(),conversationId:c,role:'user',origin:'human',content:body.content,createdAt:date,status:'complete',runId:null};messages=[...messages,message];value={message,assignments:[assignment]};status=202;}
 else if(path==='/assignments'&&method==='GET')value={assignments};
 else if(/^\/assignments\/[a-f0-9-]{36}$/.test(path)){value={assignment:assignments[0],result:{text:'**Background result** from the selected worker.',offset:0,end:'**Background result** from the selected worker.'.length,total:'**Background result** from the selected worker.'.length,truncated:false},events:[{name:'tool',summary:'Inspected the requested files.'}],localRuns:[],context:{selectedMessages:1,omittedMessages:0,characters:40,truncated:false}};}
 else if(path==='/network/local-trust'){if(method==='POST'){assert.equal(body.confirm,true);assert.equal(body.fingerprint,'a'.repeat(64));trustGranted=true;}value={platform:'win32',supported:true,trusted:trustGranted,fingerprint:'a'.repeat(64),certificateName:'Relay Local Network',scope:'current-user'};}
 else if(path==='/network')value={enabled:true,listening:true,url:'https://192.168.1.20:3443',address:'192.168.1.20',port:3443,controllerOrigins:['https://controller.example'],publicCA:'fixture-public-ca',fingerprint:'a'.repeat(64),transport:{kind:'webtransport-v1',endpoint:'https://192.168.1.20:3443/relay',pin:'b'.repeat(64)},transportError:null,error:null,interfaces:[{name:'Wi-Fi',address:'192.168.1.20',netmask:'255.255.255.0'}],devices:[]};
 else if(path==='/network/connection-qr'){await route.fulfill({status:200,contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><rect width="160" height="160" fill="white"/></svg>'});return;}
 else if(path==='/network/invites'&&method==='POST')value={code:'ABCD-EFGH-JKMP',expiresAt:Date.now()+300000};
 else if(path==='/network/computers')value={computers:[{id:pc,name:'Render PC',platform:'win32',online:true,ready:true,modelCount:1}]};
 else if(path==='/health')value={service:'relay',ok:true,instanceId:'fixture'};
 else if(path==='/tasks')value={tasks:[]};
 else if(path==='/integrations/typesafe')value={configured:false,enabled:false,models:[],storage:{available:true}};
 else if(path==='/integrations/typesafe/credential-request')value={nonce:'fixture-nonce',expiresAt:new Date(Date.now()+60000).toISOString()};
 else if(path==='/terminal')value={session:null};
 else if(path==='/terminal/shells')value={platform:'win32',engine:'ready',shells:[]};
 else if(path==='/groups//attachments')value=[];
 else if(path==='/capabilities/'+a+'/browser')value={grant:{enabled:false},status:{granted:false,available:true,running:false,humanControl:false,url:null,sessionId:null}};
 else if(path==='/providers/refresh')value={providers:[accounts[0]]};
 else {unexpected.push(method+' '+path);status=404;value={error:'Unexpected synthetic API'};}
 await route.fulfill({status,contentType:'application/json',body:JSON.stringify(value)});});
 try{await page.goto(vite.resolvedUrls!.local[0]);const composer=page.getByRole('textbox',{name:'Message Mira',exact:true});await composer.waitFor();await page.locator('main.conversation-pane.is-empty').waitFor({state:'visible'});await mkdir(process.env.RELAY_UI_SCREENSHOTS||'.data-ui-preview/connected-ui',{recursive:true});for(const width of [1440,375]){await page.setViewportSize({width,height:1000});await page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));await page.screenshot({path:(process.env.RELAY_UI_SCREENSHOTS||'.data-ui-preview/connected-ui')+'/'+theme+'-empty-chat-'+width+'.png'});await writeFile((process.env.RELAY_UI_SCREENSHOTS||'.data-ui-preview/connected-ui')+'/'+theme+'-empty-chat-'+width+'.json',JSON.stringify(await page.evaluate(()=>({theme:document.documentElement.dataset.theme,mainClass:document.querySelector('main.conversation-pane')?.className,composer:document.querySelector('main.conversation-pane .composer')?.getBoundingClientRect().toJSON(),welcome:document.querySelector('main.conversation-pane .simple-empty')?.getBoundingClientRect().toJSON()})),null,2));}await page.setViewportSize({width:1440,height:1000});await composer.fill('@');await page.getByRole('option',{name:/Render PC/}).waitFor();await page.keyboard.press('Escape');await composer.fill('@Worker: inspect the fixture');await page.getByRole('button',{name:'Send message',exact:true}).click();await page.getByText('@Worker: inspect the fixture',{exact:true}).waitFor();assert.equal(calls.filter(v=>v.method==='POST'&&v.path==='/assignments').length,1);assert.equal(calls.some(v=>v.method==='POST'&&/\/messages$/.test(v.path)),false);await page.locator('.assignment-card button').first().click();await page.getByText('Background result',{exact:true}).waitFor();
 for(const width of [1440,320]){await page.setViewportSize({width,height:1000});await page.getByRole('button',{name:'Chat options',exact:true}).click();await page.getByRole('button',{name:'Settings',exact:true}).last().click();await page.getByRole('heading',{name:'Subscription accounts',exact:true}).waitFor();await page.getByRole('heading',{name:'Work',exact:true}).waitFor();const secureField=page.locator('input[name=typesafe-secure-key]');await secureField.waitFor();assert.equal(await secureField.getAttribute('type'),'password');assert.equal(await secureField.getAttribute('autocomplete'),'new-password');assert.equal(await secureField.getAttribute('spellcheck'),'false');assert.ok((await secureField.evaluate(input=>getComputedStyle(input).backgroundColor)).startsWith('rgb('));await secureField.fill('RELAY_UI_SYNTHETIC_CREDENTIAL');assert.equal(calls.some(call=>JSON.stringify(call.body||{}).includes('RELAY_UI_SYNTHETIC_CREDENTIAL')),false);await page.getByRole('button',{name:'Sign in with official CLI',exact:true}).last().click();await page.getByText('Use the isolated official sign-in flow.',{exact:true}).waitFor();assert.equal(new URL(await page.getByRole('link',{name:/Open official Claude sign-in/}).getAttribute('href')||'').protocol,'https:');await page.getByText('Usage and model settings',{exact:true}).last().click();await page.getByText('Fixture model',{exact:true}).last().waitFor();await page.evaluate(()=>{const d=document.querySelector('[role=dialog]')!;if(d.scrollWidth>d.clientWidth+2)throw Error('Dialog overflows horizontally');});await mkdir('.data-ui-preview/connected-ui',{recursive:true});await page.screenshot({path:'.data-ui-preview/connected-ui/'+theme+'-accounts-'+width+'.png'});await page.keyboard.press('Escape');
 await page.getByRole('button',{name:'Chat options',exact:true}).click();await page.getByRole('button',{name:'Devices & computers',exact:true}).click();await page.getByRole('tab',{name:'Computer',exact:true}).click();await page.getByRole('heading',{name:'Connected computers',exact:true}).waitFor();await page.getByText('Render PC',{exact:true}).waitFor();await page.evaluate(()=>{const d=document.querySelector('[role=dialog]')!;if(d.scrollWidth>d.clientWidth+2)throw Error('Network dialog overflows horizontally');});await page.screenshot({path:'.data-ui-preview/connected-ui/'+theme+'-network-'+width+'.png'});await page.keyboard.press('Escape');}
 for(const width of [1440,320]){await page.setViewportSize({width,height:1000});if(width===320)await page.getByRole('button',{name:'Open agent roster',exact:true}).click();const phone=page.getByRole('button',{name:'Connect your phone',exact:true});const settings=page.locator('.sidebar-settings');assert.equal(await phone.evaluate((node,settings)=>node.previousElementSibling===settings,await settings.elementHandle()),true);const priorInvites=calls.filter(v=>v.path==='/network/invites'&&v.method==='POST').length,priorTrust=calls.filter(v=>v.path==='/network/local-trust'&&v.method==='POST').length;await phone.click();const dialog=page.getByRole('dialog',{name:'Connect your phone',exact:true});await dialog.waitFor();await dialog.getByRole('heading',{name:'Scan to connect your phone',exact:true}).waitFor();const qr=dialog.getByRole('img',{name:'QR code for the controller website and public host connection details',exact:true});await qr.waitFor();await qr.evaluate((img:HTMLImageElement)=>{if(!img.complete||!img.naturalWidth)throw Error('QR image did not load');});assert.equal(await dialog.getByRole('tablist').count(),0);assert.equal(calls.filter(v=>v.path==='/network/local-trust'&&v.method==='POST').length,priorTrust);assert.equal(await dialog.getByRole('button',{name:'Trust Relay on this computer',exact:true}).count(),0);await dialog.getByText('No certificate installation needed.',{exact:false}).waitFor();assert.equal(calls.filter(v=>v.path==='/network/local-trust'&&v.method==='POST').length,0);assert.equal(calls.filter(v=>v.path==='/network/invites'&&v.method==='POST').length,priorInvites);assert.equal(calls.some(v=>v.path==='/network/enable'&&v.method==='POST'),false);await dialog.getByRole('button',{name:'Connect phone',exact:true}).focus();await page.keyboard.press('Tab');await page.waitForFunction(()=>document.activeElement?.tagName==='SUMMARY');await page.keyboard.press('Enter');assert.equal(await dialog.locator('.network-advanced').getAttribute('open'),'');await page.keyboard.press('Enter');assert.equal(await dialog.locator('.network-advanced').getAttribute('open'),null);await dialog.getByRole('button',{name:'Connect phone',exact:true}).click();await dialog.getByRole('textbox',{name:'One-time connection code',exact:true}).waitFor();assert.equal(await dialog.getByRole('textbox',{name:'One-time connection code',exact:true}).inputValue(),'ABCD-EFGH-JKMP');assert.equal(calls.filter(v=>v.path==='/network/invites'&&v.method==='POST').length,priorInvites+1);await dialog.evaluate(d=>{if(d.scrollWidth>d.clientWidth+2)throw Error('Phone dialog overflows');});await page.screenshot({path:'.data-ui-preview/connected-ui/'+theme+'-phone-'+width+'.png'});await page.keyboard.press('Escape');await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='Connect your phone');}
 assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
 }finally{await context.close();}}
 }finally{await browser.close();await vite.close();}
});

const previewImage='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBxsAAAAASUVORK5CYII=';
const groupId='10000000-0000-4000-8000-000000000006';
const groupRoom={id:groupId,title:'Product team',topic:'Review a local UI fixture',agentIds:[a,b],mode:'moderated',moderatorAgentId:a,createdAt:date,updatedAt:date};

async function openRedesignFixture(browser:import('playwright').Browser,url:string,theme:string,zeroBots=false){
 const context=await browser.newContext({viewport:{width:1440,height:1000}}),page=await context.newPage();page.setDefaultTimeout(10000);
 const calls:{path:string;method:string;body:any}[]=[],unexpected:string[]=[],errors:string[]=[];
 const fixtureAgents=zeroBots?[]:agents;
 const conversations:any[]=zeroBots?[]:[conversation];
 const originalMessages=[{id:'fixture-user',conversationId:c,role:'user',origin:'human',content:'Review https://example.test/brief',createdAt:date,status:'complete',runId:null},{id:'fixture-assistant',conversationId:c,role:'assistant',content:'**Fixture plan**\n\nRead the [reference guide](https://example.test/guide), then inspect the layout.',createdAt:date,status:'complete',runId:null}];
 const content=new Map<string,any[]>([[c,originalMessages]]),files=new Map<string,any[]>();
 await page.addInitScript(({a,theme})=>{
  localStorage.setItem('relay.agent',a);localStorage.setItem('relay.advanced','false');localStorage.setItem('relay.appearance',theme);
  (window as any).__name=(value:unknown)=>value;
  (window as any).EventSource=class{close(){}addEventListener(){}removeEventListener(){}};
  (window as any).__voiceStarts=0;
  (window as any).SpeechRecognition=class{
   continuous=false;interimResults=false;lang='';onresult=null;onerror=null;onend:(()=>void)|null=null;
   start(){(window as any).__voiceStarts++;}stop(){this.onend?.();}abort(){}
  };
 },{a,theme});
 page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/api/**',async route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname.slice(4),method=request.method(),body=request.postData()?request.postDataJSON():undefined;
  calls.push({path,method,body});let value:any,status=200;
  if(path==='/bootstrap')value={csrfToken:'synthetic-csrf',version:'fixture',homeDirectory:'C:\\fixture',agents:fixtureAgents,conversations,rooms:zeroBots?[]:[groupRoom],providers:[account('default-claude','Personal')],settings:{appearance:theme,maxRunSeconds:60,maxModelCalls:3}};
  else if(path==='/agents/'+a)value={agent:fixtureAgents.find(item=>item.id===a)??agents[0],conversations,files:[],telegram:{configured:false,enabled:false,running:false}};
  else if(path==='/agents'&&method==='POST'){value={...bot(a,body.name),...body,id:a};fixtureAgents.push(value);status=201;}
  else if(path==='/agents/'+b)value={agent:agents[1],conversations:[],files:[],telegram:{configured:false,enabled:false,running:false}};
  else if(path==='/agents/'+a+'/conversations'&&method==='POST'){value={...conversation,id:crypto.randomUUID(),title:'New fixture conversation'};conversations.unshift(value);content.set(value.id,[]);status=201;}
  else if(/^\/conversations\/[^/]+$/.test(path)){const id=path.split('/')[2];value={conversation:conversations.find(item=>item.id===id),messages:content.get(id)??[],runs:[]};}
  else if(/^\/conversations\/[^/]+\/attachments$/.test(path)){
   const id=path.split('/')[2];if(method==='POST'){value={id:crypto.randomUUID(),name:body.name,mimeType:body.mimeType,size:Buffer.from(body.base64,'base64').length,sha256:'a'.repeat(64),kind:'image',width:1,height:1};files.set(id,[...(files.get(id)??[]),value]);status=201;}else value=files.get(id)??[];
  }
  else if(/^\/conversations\/[^/]+\/attachments\/[^/]+$/.test(path)){
   const id=path.split('/')[2],fileId=path.split('/')[4];if(method==='DELETE'){files.set(id,(files.get(id)??[]).filter(file=>file.id!==fileId));value={ok:true};}else{await route.fulfill({status:200,contentType:'image/png',body:Buffer.from(previewImage,'base64')});return;}
  }
  else if(path==='/groups/'+groupId)value={room:groupRoom,messages:[{id:'group-fixture-message',roomId:groupId,role:'assistant',agentId:b,authorName:'Worker',content:'I reviewed the interface from the worker perspective.',createdAt:date,status:'complete'}],runs:[],interactions:[]};
  else if(/^\/groups\/[^/]*\/attachments$/.test(path))value=[];
  else if(/^\/dispatcher\/drafts\/[^/]+\/attachments$/.test(path))value=[];
  else if(path==='/workspace')value={tasks:[],capabilities:[],routing:{availability:[],recent:[]},artifacts:[],knowledge:[],operation:{node:'fixture',installDirectory:'Synthetic preview',dataDirectory:'Synthetic preview'}};
  else if(path==='/providers/refresh'&&method==='POST')value={providers:[account('default-claude','Personal')]};
  else if(path==='/assignments')value={assignments:[]};
  else if(path==='/tasks')value={tasks:[]};
  else if(path==='/terminal')value={session:null};
  else if(path==='/terminal/shells')value={platform:'win32',engine:'ready',shells:[]};
  else if(/^\/capabilities\/[^/]+\/browser$/.test(path))value={grant:{enabled:false},status:{granted:false,available:true,running:false,humanControl:false,url:null,sessionId:null}};
  else if(path==='/health')value={service:'relay',ok:true,instanceId:'fixture'};
  else{unexpected.push(method+' '+path);status=404;value={error:'Unexpected synthetic API'};}
  await route.fulfill({status,contentType:'application/json',body:JSON.stringify(value)});
 });
 await page.goto(url);
 return {context,page,calls,unexpected,errors};
}

async function assertChatGeometry(page:import('playwright').Page,width:number){
 const measurements=await page.evaluate(()=>{
  const main=document.querySelector<HTMLElement>('main.conversation-pane')!;
  const visible=(node:Element)=>{const box=node.getBoundingClientRect();return box.width>0&&box.height>0&&getComputedStyle(node).visibility!=='hidden';};
  const boxes=(selector:string)=>Array.from(main.querySelectorAll(selector)).filter(visible).map(node=>({name:node.getAttribute('aria-label')||node.textContent?.trim()||node.tagName,rect:node.getBoundingClientRect().toJSON()}));
  return {viewport:innerWidth,documentWidth:document.documentElement.scrollWidth,mainWidth:main.clientWidth,mainScrollWidth:main.scrollWidth,header:boxes('.chat-header button'),composer:boxes('.simple-composer textarea,.simple-composer button')};
 });
 assert.ok(measurements.documentWidth<=measurements.viewport+1,'document overflows at '+width);
 assert.ok(measurements.mainScrollWidth<=measurements.mainWidth+1,'conversation overflows at '+width);
 for(const [label,items] of [['header',measurements.header],['composer',measurements.composer]] as const){
  for(const item of items)assert.ok(item.rect.x>=-1&&item.rect.right<=width+1,`${label} control ${item.name} leaves viewport ${width}`);
  for(let i=0;i<items.length;i++)for(let j=i+1;j<items.length;j++){
   const one=items[i].rect,two=items[j].rect;
   assert.ok(Math.min(one.right,two.right)-Math.max(one.x,two.x)<=1||Math.min(one.bottom,two.bottom)-Math.max(one.y,two.y)<=1,`${label} controls overlap at ${width}: ${items[i].name}/${items[j].name}`);
  }
 }
}

test('redesigned workspace preserves responsive navigation, replies, image paste and conversational controls',{skip:!enabled,timeout:180000},async()=>{
 const vite=await createServer({cacheDir:resolve('.data-ui-preview/redesign-vite'),server:{port:0,host:'127.0.0.1'},logLevel:'error'});await vite.listen();
 const browser=await chromium.launch({headless:true,channel:process.env.RELAY_TEST_BROWSER_CHANNEL||'chrome'});
 const screenshotRoot=process.env.RELAY_UI_SCREENSHOTS||'.data-ui-preview/connected-ui';await mkdir(screenshotRoot,{recursive:true});
 try{
  for(const theme of ['light','dark']){
   const fixture=await openRedesignFixture(browser,vite.resolvedUrls!.local[0],theme),{page}=fixture;
   try{
    const composer=page.getByRole('textbox',{name:'Message Mira',exact:true});await composer.waitFor();await page.locator('.message.assistant strong').filter({hasText:'Fixture plan'}).waitFor();
    assert.equal(await page.getByRole('link',{name:'reference guide (opens in a new tab)',exact:true}).getAttribute('href'),'https://example.test/guide');
    assert.equal(await page.getByRole('link',{name:'https://example.test/brief (opens in a new tab)',exact:true}).getAttribute('href'),'https://example.test/brief');
    for(const width of [1440,768,414,375,320]){
     await page.setViewportSize({width,height:1000});await assertChatGeometry(page,width);
     await page.screenshot({path:screenshotRoot+'/'+theme+'-conversation-'+width+'.png'});
     if(width<=768){
      await page.getByRole('button',{name:'Open agent roster',exact:true}).click();await page.waitForFunction(()=>{const rect=document.querySelector('.roster.mobile-open')?.getBoundingClientRect();return !!rect&&rect.x>=-0.5;});
      const footer=await page.locator('.roster-bottom').evaluate(element=>({outer:element.closest('.roster')!.getBoundingClientRect().toJSON(),items:Array.from(element.querySelectorAll('button')).filter(button=>button.getBoundingClientRect().width>0).map(button=>({name:button.getAttribute('aria-label')||button.textContent,rect:button.getBoundingClientRect().toJSON()}))}));
      await writeFile(screenshotRoot+'/'+theme+'-footer-'+width+'.json',JSON.stringify(footer,null,2));await page.screenshot({path:screenshotRoot+'/'+theme+'-navigation-'+width+'.png'});for(const item of footer.items){assert.ok(item.rect.height>=43.999&&item.rect.width>=43.999,'mobile footer target below44px at '+width+': '+item.name);assert.ok(item.rect.x>=footer.outer.x-1&&item.rect.right<=footer.outer.right+1,'footer action leaves drawer: '+item.name);assert.ok(item.rect.bottom<=1000+1,'footer action leaves viewport');}
      for(let i=0;i<footer.items.length;i++)for(let j=i+1;j<footer.items.length;j++){const one=footer.items[i].rect,two=footer.items[j].rect;assert.ok(Math.min(one.right,two.right)-Math.max(one.x,two.x)<=1||Math.min(one.bottom,two.bottom)-Math.max(one.y,two.y)<=1,'mobile footer actions overlap at '+width+': '+footer.items[i].name+' / '+footer.items[j].name);}
      await page.screenshot({path:screenshotRoot+'/'+theme+'-navigation-'+width+'.png'});
      await page.keyboard.press('Escape');await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='Open agent roster');
     }
    }
    await page.setViewportSize({width:1440,height:1000});
    await composer.fill('@Worker: review this fixture');await composer.focus();await page.keyboard.press('Tab');assert.equal(await page.locator(':focus').getAttribute('aria-label'),'Attach image or document');await page.keyboard.press('Tab');assert.equal(await page.locator(':focus').getAttribute('aria-label'),'Start dictation');await page.keyboard.press('Tab');assert.equal(await page.locator(':focus').getAttribute('aria-label'),'Send message');
    const microphone=page.getByRole('button',{name:'Start dictation',exact:true});await microphone.click();await page.getByRole('button',{name:'Stop dictation',exact:true}).click();assert.equal(await page.evaluate(()=>(window as any).__voiceStarts),1);assert.equal(fixture.calls.some(call=>call.method==='POST'&&/\/messages$/.test(call.path)),false);
    await page.getByRole('button',{name:'Reply to Mira',exact:true}).click();await page.locator('.composer-reply').waitFor();assert.ok((await page.locator('.composer-reply').innerText()).includes('Fixture plan'));await composer.fill('Keep this draft while cancelling the reply');await composer.press('Escape');assert.equal(await page.locator('.composer-reply').count(),0);assert.equal(await composer.inputValue(),'Keep this draft while cancelling the reply');
    await composer.evaluate((element,data)=>{const clipboard=new DataTransfer();clipboard.items.add(new File([Uint8Array.from(atob(data),character=>character.charCodeAt(0))],'clipboard.png',{type:'image/png'}));element.dispatchEvent(new ClipboardEvent('paste',{clipboardData:clipboard,bubbles:true,cancelable:true}));},previewImage);
    await page.getByRole('button',{name:'Remove attachment clipboard.png',exact:true}).waitFor();assert.equal(fixture.calls.filter(call=>call.method==='POST'&&call.path==='/conversations/'+c+'/attachments').length,1);await page.getByRole('button',{name:'Remove attachment clipboard.png',exact:true}).click();await page.getByRole('button',{name:'Remove attachment clipboard.png',exact:true}).waitFor({state:'detached'});assert.equal(await composer.inputValue(),'Keep this draft while cancelling the reply');
    await page.getByRole('button',{name:'Boss Chat',exact:true}).click();await page.getByRole('main',{name:'Boss Chat',exact:true}).waitFor();assert.equal(await page.locator('.agent-row.selected').count(),0);assert.equal(await page.locator('.agent-row[aria-current="page"]').count(),0);await page.screenshot({path:screenshotRoot+'/'+theme+'-boss-1440.png'});
    await page.getByRole('button',{name:'Tasks & workspace',exact:true}).click();await page.getByRole('main',{name:'Task workspace',exact:true}).waitFor();assert.equal(await page.locator('.agent-row.selected').count(),0);await page.getByRole('heading',{name:'What would you like handled?',exact:true}).waitFor();await page.setViewportSize({width:375,height:1000});await page.screenshot({path:screenshotRoot+'/'+theme+'-workspace-375.png'});await page.getByRole('button',{name:'Chats',exact:true}).click();await composer.waitFor();
    await page.setViewportSize({width:1440,height:1000});await page.getByRole('button',{name:'Product team',exact:true}).click();await page.getByRole('textbox',{name:'Discussion topic or follow-up',exact:true}).waitFor();await page.getByText('I reviewed the interface from the worker perspective.',{exact:true}).waitFor();await page.screenshot({path:screenshotRoot+'/'+theme+'-group-1440.png'});
    await page.getByRole('button',{name:'New chat',exact:true}).click();await composer.waitFor();await page.locator('main.conversation-pane.is-empty').waitFor();const created=fixture.calls.filter(call=>call.method==='POST'&&call.path==='/agents/'+a+'/conversations');assert.equal(created.length,1);assert.deepEqual(created[0].body,{});assert.equal(await composer.inputValue(),'');assert.equal(await page.locator('.agent-row[aria-current="page"]').count(),1);assert.equal(await page.locator('.message.assistant').count(),0);
    assert.deepEqual(fixture.errors,[]);assert.deepEqual(fixture.unexpected,[]);
   }finally{await fixture.context.close();}
  }
  const empty=await openRedesignFixture(browser,vite.resolvedUrls!.local[0],'light',true);
  try{await empty.page.setViewportSize({width:375,height:1000});await empty.page.getByRole('button',{name:'Open agent roster',exact:true}).click();await empty.page.getByRole('button',{name:'New chat',exact:true}).click();const dialog=empty.page.getByRole('dialog',{name:'Create a bot',exact:true});await dialog.waitFor();await empty.page.waitForFunction(()=>document.querySelector('[role="dialog"]')?.contains(document.activeElement));assert.equal(await dialog.getByRole('textbox',{name:'Name',exact:true}).evaluate(input=>{const box=input.getBoundingClientRect();return input===document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);}),true,'drawer cannot cover the focused create-bot field');await empty.page.screenshot({path:screenshotRoot+'/light-create-bot-375.png'});await dialog.getByRole('button',{name:'Cancel',exact:true}).click();await dialog.waitFor({state:'detached'});assert.equal(await empty.page.evaluate(()=>{const active=document.activeElement as HTMLElement;const box=active?.getBoundingClientRect();return !!box&&box.width>0&&box.height>0&&box.x>=0&&box.right<=innerWidth&&box.y>=0&&box.bottom<=innerHeight;}),true,'dismissal restores visible focus');await empty.page.getByRole('button',{name:'New chat',exact:true}).click();await dialog.waitFor();await dialog.getByRole('textbox',{name:'Name',exact:true}).fill('Preview bot');await dialog.getByRole('button',{name:'Create bot',exact:true}).click();await dialog.waitFor({state:'detached'});await empty.page.getByRole('textbox',{name:'Message Preview bot',exact:true}).waitFor();assert.equal(empty.calls.filter(call=>call.path==='/agents'&&call.method==='POST').length,1);await empty.page.screenshot({path:screenshotRoot+'/light-created-bot-375.png'});assert.deepEqual(empty.errors,[]);assert.deepEqual(empty.unexpected,[]);}finally{await empty.context.close();}
 }finally{await browser.close();await vite.close();}
});