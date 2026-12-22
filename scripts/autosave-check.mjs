// Headless check: real edits write the encrypted vault; looking around does not.
// The Supabase client is fake. This script never contacts Supabase and never writes a real budget.
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, normalize} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const PASSPHRASE = 'local-vault-passphrase-9f3a';
const USER = '00000000-0000-4000-8000-000000000001';
const failures = [];
const dialogs = [];
const blocked = [];
const cdnRequests = [];

const mockSource = String.raw`window.__vaultMock=(function(){
  var USER=${JSON.stringify(USER)};
  var rows=new Map();
  var mock={inserts:[],attempts:[],applied:[],failUpdate:false,forceVersion:0,loseResponse:false,delayUpdate:0};
  function result(data,error){return {data:data,error:error};}
  function query(table,op,payload){
    var filters=[];
    var api={
      select:function(){return api;},
      eq:function(col,val){filters.push([col,val]);return api;},
      order:function(){return api;},
      maybeSingle:function(){return run();},
      then:function(resolve,reject){return run().then(resolve,reject);}
    };
    async function run(){
      if(table==='app_admins')return result(null,null);
      if(table==='signup_allowlist')return result([],null);
      if(table!=='vaults')return result(null,{message:'unexpected table '+table});
      var userId=(payload&&payload.user_id)||((filters.find(function(f){return f[0]==='user_id';})||[])[1]);
      if(op==='insert'){
        mock.inserts.push(JSON.parse(JSON.stringify(payload)));
        if(rows.has(userId))return result(null,{code:'23505',message:'duplicate'});
        var created={user_id:userId,ciphertext:payload.ciphertext,version:payload.version||1};
        rows.set(userId,created);
        return result({version:created.version},null);
      }
      if(op==='select'){
        var found=rows.get(userId);
        return result(found?{ciphertext:found.ciphertext,version:found.version}:null,null);
      }
      if(op==='update'){
        var expected=(filters.find(function(f){return f[0]==='version';})||[])[1];
        var attempt={user_id:userId,version:payload.version,expected:expected,ciphertext:payload.ciphertext,filters:filters.map(function(f){return [f[0],f[1]];})};
        mock.attempts.push(attempt);
        if(mock.delayUpdate)await new Promise(function(r){setTimeout(r,Number(mock.delayUpdate)||0);});
        if(mock.forceVersion){var ahead=rows.get(userId);if(ahead)ahead.version=mock.forceVersion;}
        var row=rows.get(userId);
        if(mock.loseResponse){
          if(row&&Number(row.version)===Number(expected)){row.ciphertext=payload.ciphertext;row.version=payload.version;mock.applied.push(attempt);}
          return result(null,{message:'response lost'});
        }
        if(mock.failUpdate)return result(null,{message:'network down'});
        if(!row||Number(row.version)!==Number(expected))return result(null,null);
        row.ciphertext=payload.ciphertext;
        row.version=payload.version;
        mock.applied.push(attempt);
        return result({version:row.version},null);
      }
      return result(null,{message:'unsupported'});
    }
    return api;
  }
  mock.state=function(){
    var row=rows.get(USER)||null;
    return {users:[...rows.keys()],version:row?row.version:0,ciphertext:row?row.ciphertext:'',inserts:mock.inserts.length,attempts:mock.attempts.length,applied:mock.applied.length,appliedVersions:mock.applied.map(function(row){return row.version;}),last:mock.applied[mock.applied.length-1]||mock.attempts[mock.attempts.length-1]||null,insert:mock.inserts[0]||null};
  };
  window.supabase={createClient:function(){return {
    auth:{
      getSession:function(){return Promise.resolve({data:{session:{user:{id:USER,email:'autosave-check@example.invalid'}}},error:null});},
      signOut:function(){return Promise.resolve({error:null});},
      signInWithPassword:function(){return Promise.resolve({data:null,error:{message:'not used'}});},
      signUp:function(){return Promise.resolve({data:null,error:{message:'not used'}});},
      onAuthStateChange:function(){return {data:{subscription:{unsubscribe:function(){}}}};}
    },
    from:function(table){return {select:function(){return query(table,'select',null);},insert:function(row){return query(table,'insert',row);},update:function(row){return query(table,'update',row);},delete:function(){return query(table,'delete',null);}};},
    rpc:function(){return Promise.resolve({data:false,error:null});}
  };}};
  return mock;
})();`;

function fail(message){
  failures.push(message);
  console.error('FAIL', message);
}
function sleep(ms){return new Promise(resolve => setTimeout(resolve, ms));}
function mime(file){
  if(file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if(file.endsWith('.html')) return 'text/html; charset=utf-8';
  return 'application/octet-stream';
}

function startServer(){
  return new Promise(resolve => {
    const server = createServer(async (req, res) => {
      try{
        const url = new URL(req.url, 'http://127.0.0.1');
        const rel = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
        const file = normalize(join(root, rel));
        if(!file.startsWith(root)){res.writeHead(403); res.end('no'); return;}
        const body = await readFile(file);
        res.writeHead(200, {'Content-Type': mime(file), 'Cache-Control': 'no-store'});
        res.end(body);
      }catch{
        res.writeHead(404); res.end('missing');
      }
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function startChrome(profile){
  const chrome = spawn('google-chrome', [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--remote-allow-origins=*', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'
  ], {stdio:['ignore','pipe','pipe']});
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(Error('Chrome did not open a debugging port')), 20000);
    const onData = chunk => {
      buf += chunk.toString();
      const match = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if(!match) return;
      clearTimeout(timer);
      resolve({chrome, wsUrl: match[1]});
    };
    chrome.stderr.on('data', onData);
    chrome.stdout.on('data', onData);
    chrome.on('exit', code => {clearTimeout(timer); reject(Error('Chrome exited '+code));});
  });
}

function connect(wsUrl){
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  const listeners = [];
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(Error('DevTools socket failed')));
  });
  ws.addEventListener('message', event => {
    const msg = JSON.parse(event.data);
    if(msg.id && pending.has(msg.id)){
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      if(msg.error) waiter.reject(Error(msg.error.message || 'cdp'));
      else waiter.resolve(msg.result || {});
    }else if(msg.method){
      for(const listener of listeners) listener(msg);
    }
  });
  return {
    ws,
    on: listener => listeners.push(listener),
    async send(method, params={}, sessionId){
      await ready;
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, {resolve, reject});
        const payload = {id, method, params};
        if(sessionId) payload.sessionId = sessionId;
        ws.send(JSON.stringify(payload));
      });
    }
  };
}

async function main(){
  const profile = await mkdtemp(join(tmpdir(), 'forecast-autosave-'));
  const server = await startServer();
  const port = server.address().port;
  const pageUrl = `http://127.0.0.1:${port}/`;
  let chrome, client;
  try{
    const started = await startChrome(profile);
    chrome = started.chrome;
    client = connect(started.wsUrl);
    const target = await client.send('Target.createTarget', {url: 'about:blank'});
    const attached = await client.send('Target.attachToTarget', {targetId: target.targetId, flatten: true});
    const sessionId = attached.sessionId;
    const send = (method, params) => client.send(method, params, sessionId);

    client.on(async msg => {
      if(msg.sessionId !== sessionId) return;
      if(msg.method === 'Page.javascriptDialogOpening'){
        dialogs.push(msg.params.message || '');
        await send('Page.handleJavaScriptDialog', {accept: false}).catch(() => {});
      }
      if(msg.method === 'Fetch.requestPaused'){
        const url = msg.params.request.url;
        const id = msg.params.requestId;
        if(/supabase\.co/i.test(url)){
          blocked.push(url);
          await send('Fetch.failRequest', {requestId: id, errorReason: 'BlockedByClient'}).catch(() => {});
          return;
        }
        if(/jsdelivr\.net|\/supabase\.js/i.test(url)){
          cdnRequests.push(url);
          await send('Fetch.failRequest', {requestId: id, errorReason: 'BlockedByClient'}).catch(() => {});
          return;
        }
        await send('Fetch.continueRequest', {requestId: id}).catch(() => {});
      }
      if(msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error'){
        const text = (msg.params.args || []).map(arg => arg.value || arg.description || '').join(' ');
        if(text) console.error('page', text.slice(0, 300));
      }
      if(msg.method === 'Runtime.exceptionThrown'){
        console.error('page exception', msg.params.exceptionDetails?.text || msg.params.exceptionDetails?.exception?.description || '');
      }
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', {source: mockSource});
    await send('Fetch.enable', {patterns: [{urlPattern: '*'}]});
    await send('Page.navigate', {url: pageUrl});

    const evalJson = async expression => {
      const result = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
      if(result.exceptionDetails){
        throw Error(result.exceptionDetails.text || result.exceptionDetails.exception?.description || 'evaluate failed');
      }
      return result.result?.value;
    };
    const waitFor = async (expression, timeout, label) => {
      const start = Date.now();
      let last;
      while(Date.now() - start < timeout){
        last = await evalJson(expression);
        if(last) return last;
        await sleep(100);
      }
      throw Error('Timed out waiting for '+label+' ('+JSON.stringify(last)+')');
    };
    const click = async selector => {
      const ok = await evalJson(`(() => {const el=document.querySelector(${JSON.stringify(selector)}); if(!el) return false; el.click(); return true;})()`);
      if(!ok) throw Error('Missing '+selector);
    };
    const setWeather = async value => {
      const mode = ['clear','rain','snow','storm','windy','sakura','fall','sunny'][Number(value)];
      const ok = await evalJson(`(() => {const el=document.querySelector(${JSON.stringify('input[name="weather"][value="'+mode+'"]')}); if(!el) return false; el.click(); return el.checked;})()`);
      if(!ok) throw Error('Missing weather choice '+(mode||value));
    };
    const state = () => evalJson('window.__vaultMock.state()');
    const counts = () => evalJson('({applied:window.__vaultMock.applied.length, attempts:window.__vaultMock.attempts.length, status:document.getElementById("saveStatus")?.textContent||"", warning:document.getElementById("storageWarningText")?.textContent||"", warningHidden:document.getElementById("storageWarning")?.hidden, modal:!!document.getElementById("modal")?.open, idle:!!document.getElementById("idleNotice")?.open})');

    console.log('Opening the vault screen…');
    await waitFor(`document.getElementById('vaultSubmit') && !document.getElementById('vaultSubmit').disabled && document.getElementById('vaultSubmit').textContent.includes('Create encrypted vault')`, 30000, 'vault setup');
    await evalJson(`(() => {document.getElementById('vaultPassword').value=${JSON.stringify(PASSPHRASE)}; document.getElementById('vaultConfirm').value=${JSON.stringify(PASSPHRASE)}; return true;})()`);
    await click('#vaultSubmit');
    console.log('Deriving the vault key (this is the slow step)…');
    await waitFor(`!document.body.classList.contains('vault-locked') && document.getElementById('pageTitle')?.textContent==='Monthly'`, 120000, 'unlock');
    await evalJson(`(() => {window.__downloads=0; const orig=HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click=function(){ if(this.download) window.__downloads++; return orig.apply(this, arguments); }; return true; })()`);
    await waitFor(`document.getElementById('saveStatus')?.textContent==='Saved' && window.__vaultMock.inserts.length===1 && window.__vaultMock.applied.length===0`, 10000, 'clean vault');

    const visibleSaves = await evalJson(`(() => {const shown=el=>{for(let node=el;node&&node.nodeType===1;node=node.parentElement){const s=getComputedStyle(node);if(node.hidden||s.display==='none'||s.visibility==='hidden')return false}return true}; return [...document.querySelectorAll('button')].filter(el => {if(!shown(el)) return false; const t=(el.textContent||'').replace(/\\s+/g,' ').trim(); return el.dataset.action==='save-html' || t==='Save' || t==='Save HTML' || t==='Save encrypted vault';}).map(el => (el.id||el.className)+': '+(el.textContent||'').trim());})()`);
    if(visibleSaves.length) fail('A vault Save control is visible after unlock: '+visibleSaves.join(', '));
    const pillIsButton = await evalJson(`document.getElementById('saveState')?.tagName==='BUTTON'`);
    if(pillIsButton) fail('The quiet status is a button');

    async function settled(){
      const before = await counts();
      await sleep(900);
      const after = await counts();
      return {before, after};
    }

    console.log('Looking around…');
    const lookStart = await counts();
    for(const view of ['year','future','budgets','assets','investments','overview']) await click(`[data-view="${view}"]`);
    await click('[data-action="ledger-mode"][data-id="list"]');
    await click('[data-action="ledger-mode"][data-id="calendar"]');
    await evalJson(`(() => {const sel=document.getElementById('monthSelect'); sel.value=String((Number(sel.value)+1)%12); sel.dispatchEvent(new Event('change',{bubbles:true})); return true;})()`);
    await click('#compactNext');
    await click('#compactPrev');
    await click('#compactToday');
    await evalJson(`window.scrollTo(0, 600); window.dispatchEvent(new Event('scroll')); true`);
    await evalJson(`(() => {const sel=document.getElementById('chartCategory'); if(!sel) return false; sel.value='categories'; sel.dispatchEvent(new Event('change',{bubbles:true})); return true;})()`);
    await evalJson(`(() => {const input=document.getElementById('txSearch'); if(!input) return false; input.value='rent'; input.dispatchEvent(new Event('input',{bubbles:true})); return true;})()`);
    await click('[data-action="rain-clear-filters"]');
    await click('[data-action="calendar-add"]');
    await waitFor(`document.getElementById('modalTitle')?.textContent==='Add a transaction' && !!document.getElementById('entryDate')?.value`, 5000, 'calendar add form');
    await click('[data-action="close-modal"]');
    await click('[data-view="year"]');
    const openedMonth = await evalJson(`(() => {const el=document.querySelector('[data-action="open-period"]'); if(!el) return false; el.click(); return true;})()`);
    if(!openedMonth) fail('Could not open a month from the yearly view');
    await click('#settingsTop');
    await click('[data-view="overview"]');
    await click('[data-action="tx-tab"][data-id="rules"]');
    await click('[data-action="tx-tab"][data-id="entries"]');
    const looked = await settled();
    if(looked.after.attempts !== lookStart.attempts || looked.after.applied !== lookStart.applied){
      fail('Looking around wrote the vault (attempts '+lookStart.attempts+'→'+looked.after.attempts+', applied '+lookStart.applied+'→'+looked.after.applied+')');
    }

    async function waitApplied(n, label){
      await waitFor(`window.__vaultMock.applied.length===${n} && document.getElementById('saveStatus')?.textContent==='Saved' && document.getElementById('storageWarning')?.hidden`, 20000, label);
    }

    console.log('Adding, editing, and deleting a transaction…');
    await click('#compactToday');
    await click('#globalAdd');
    await waitFor(`!!document.getElementById('entryDescription')`, 5000, 'add form');
    await evalJson(`(() => {document.getElementById('entryDescription').value='Coffee'; document.getElementById('entryAmount').value='12.50'; return true;})()`);
    await click('#modalForm button[type="submit"]');
    await waitApplied(1, 'add');

    await click('[data-action="ledger-mode"][data-id="list"]');
    const afterList = await settled();
    if(afterList.after.applied !== 1) fail('Switching to List wrote the vault');
    await click('[data-action="edit-entry"]');
    await waitFor(`document.getElementById('entryDescription')?.value==='Coffee'`, 5000, 'edit form');
    await evalJson(`(() => {document.getElementById('entryDescription').value='Coffee shop'; return true;})()`);
    await click('#modalForm button[type="submit"]');
    await waitApplied(2, 'edit');

    await click('[data-action="delete-entry"]');
    await waitFor(`document.getElementById('modalTitle')?.textContent.includes('Delete')`, 5000, 'delete confirm');
    await click('#modalForm button[type="submit"]');
    await waitApplied(3, 'delete');
    await click('[data-action="ledger-mode"][data-id="calendar"]');
    const afterCalendar = await settled();
    if(afterCalendar.after.applied !== 3) fail('Switching back to Calendar wrote the vault');

    console.log('Changing category, accent, and workspace settings…');
    await click('#settingsTop');
    await click('[data-action="archive-category"][data-id="giving"]');
    await waitApplied(4, 'category');
    await click('[data-action="set-accent"][data-id="#5aa7ff"]');
    await waitApplied(5, 'accent');
    await evalJson(`(() => {document.getElementById('workspaceName').value='Trip budget'; return true;})()`);
    await click('#workspaceForm button[type="submit"]');
    await waitApplied(6, 'workspace');
    const settingsSaves = await evalJson(`(() => {const shown=el=>{for(let node=el;node&&node.nodeType===1;node=node.parentElement){const s=getComputedStyle(node);if(node.hidden||s.display==='none'||s.visibility==='hidden')return false}return true}; return [...document.querySelectorAll('button')].filter(el => shown(el) && (el.dataset.action==='save-html' || (el.textContent||'').trim()==='Save encrypted vault')).map(el => el.textContent.trim());})()`);
    if(settingsSaves.length) fail('Settings still shows a vault Save control: '+settingsSaves.join(', '));

    console.log('Checking a failed save stays on the page…');
    const beforeFail = await state();
    await evalJson(`window.__vaultMock.failUpdate=true; true`);
    await setWeather('0');
    await waitFor(`!document.getElementById('storageWarning').hidden && !document.getElementById('saveRetry').hidden && (document.getElementById('storageWarningText').textContent||'').includes('network down') && !document.getElementById('modal').open && !document.getElementById('idleNotice').open`, 20000, 'visible failure');
    const failed = await state();
    if(failed.applied !== beforeFail.applied) fail('A failed save was stored');
    if(failed.version !== beforeFail.version) fail('A failed save changed the vault version');
    await click('[data-view="year"]');
    const stillFailed = await settled();
    if(stillFailed.after.applied !== failed.applied) fail('Opening Yearly after a failure wrote the vault');
    if(stillFailed.after.modal || stillFailed.after.idle) fail('A dialog was open after the failed save');
    await evalJson(`window.__vaultMock.failUpdate=false; true`);
    await click('#saveRetry');
    await waitApplied(beforeFail.applied + 1, 'retry');

    console.log('Checking a lost save response is not another device…');
    const beforeLost = await state();
    await click('#settingsTop');
    await evalJson(`window.__vaultMock.loseResponse=true; true`);
    await setWeather('2');
    await waitApplied(beforeLost.applied + 1, 'lost response');
    const lost = await state();
    const lostView = await counts();
    if(lost.version !== beforeLost.version + 1) fail('Lost response did not keep the written version ('+lost.version+')');
    if(lost.attempts !== beforeLost.attempts + 1) fail('A lost response was sent again ('+beforeLost.attempts+'→'+lost.attempts+')');
    if((lostView.warning||'').includes('did not overwrite') || (lostView.warning||'').includes('response lost')) fail('Lost response was shown as a failure: '+lostView.warning);
    await evalJson(`window.__vaultMock.loseResponse=false; true`);
    await setWeather('0');
    await waitApplied(lost.applied + 1, 'edit after lost response');

    console.log('Checking an edit during a save still writes…');
    const beforeOverlap = await state();
    await evalJson(`window.__vaultMock.delayUpdate=2000; true`);
    await setWeather('1');
    await waitFor(`window.__vaultMock.attempts.length>${beforeOverlap.attempts}`, 10000, 'overlapping save started');
    await evalJson(`(() => {document.getElementById('workspaceName').value='During save'; document.getElementById('workspaceForm').requestSubmit(); return true;})()`);
    await evalJson(`window.__vaultMock.delayUpdate=0; true`);
    await waitApplied(beforeOverlap.applied + 2, 'edit during save');

    console.log('Checking a backup still downloads during a save…');
    const beforeBackup = await state();
    await evalJson(`window.__vaultMock.delayUpdate=2000; window.__downloads=0; true`);
    await click('#autoLockToggle');
    await waitFor(`window.__vaultMock.attempts.length>${beforeBackup.attempts}`, 10000, 'save started');
    await click('[data-action="download-backup"]');
    await waitFor(`window.__downloads>=1`, 8000, 'backup during save');
    const duringBackup = await state();
    if(duringBackup.applied !== beforeBackup.applied) fail('The backup waited until the save finished');
    if(duringBackup.attempts !== beforeBackup.attempts + 1) fail('Downloading a backup wrote the vault');
    await evalJson(`window.__vaultMock.delayUpdate=0; true`);
    await waitApplied(beforeBackup.applied + 1, 'save during backup');
    const afterBackup = await counts();
    if(afterBackup.modal || afterBackup.idle) fail('A dialog was open after downloading a backup during a save');

    console.log('Checking a newer vault is not overwritten…');
    const beforeConflict = await state();
    await evalJson(`window.__vaultMock.forceVersion=99; true`);
    await click('#settingsTop');
    await click('#autoLockToggle');
    await waitFor(`(document.getElementById('storageWarningText').textContent||'').includes('did not overwrite') && !document.getElementById('modal').open && !document.getElementById('idleNotice').open`, 20000, 'version conflict');
    const conflicted = await state();
    if(conflicted.applied !== beforeConflict.applied) fail('A conflicting save overwrote the vault');
    if(conflicted.version !== 99) fail('Conflict did not leave the newer version in place ('+conflicted.version+')');
    if(conflicted.ciphertext !== beforeConflict.ciphertext) fail('Conflict replaced the stored ciphertext');
    await click('#globalAdd');
    await waitFor(`!!document.getElementById('entryDescription')`, 5000, 'add during conflict');
    await evalJson(`(() => {document.getElementById('entryDescription').value='Should not save'; document.getElementById('entryAmount').value='1.00'; return true;})()`);
    await click('#modalForm button[type="submit"]');
    await sleep(800);
    const afterBlocked = await state();
    if(afterBlocked.applied !== conflicted.applied || afterBlocked.ciphertext !== conflicted.ciphertext) fail('An edit after a version conflict wrote the vault');
    await click('[data-action="close-modal"]');
    await click('[data-view="overview"]');
    if(dialogs.length) fail('A confirm dialog appeared: '+dialogs.join(' | '));

    const finalState = await state();
    const cipherProblems = await evalJson(`(() => {
      const pass=${JSON.stringify(PASSPHRASE)};
      const blobs=[...window.__vaultMock.inserts, ...window.__vaultMock.applied].map(row => row.ciphertext);
      return blobs.flatMap((raw, index) => {
        const problems=[];
        let env;
        try{env=JSON.parse(raw);}catch(e){return ['row '+index+' is not JSON'];}
        if(raw.includes(pass)) problems.push('row '+index+' contains the passphrase');
        if(raw.includes('forecast-local')) problems.push('row '+index+' contains plaintext budget format');
        if(raw.includes('"transactions"')) problems.push('row '+index+' contains plaintext transactions');
        if(env.format!=='forecast-html'||env.version!==3||!env.payload) problems.push('row '+index+' is not an encrypted envelope');
        if(env.payload?.format!=='forecast-encrypted'||env.payload?.algorithm!=='AES-GCM-256') problems.push('row '+index+' is not AES-256-GCM');
        if(env.data!==undefined) problems.push('row '+index+' has a plaintext data field');
        return problems;
      });
    })()`);
    for(const problem of cipherProblems) fail(problem);
    if(finalState.users.length !== 1 || finalState.users[0] !== USER) fail('Vault writes were not limited to one account: '+finalState.users.join(','));
    const versions = await evalJson(`window.__vaultMock.applied.map(row => row.version)`);
    const expectedVersions = versions.map((_, index) => index + 2);
    if(JSON.stringify(versions) !== JSON.stringify(expectedVersions)) fail('Versions were not 2, 3, 4… : '+versions.join(','));
    const filtersOk = await evalJson(`window.__vaultMock.applied.every(row => row.user_id===${JSON.stringify(USER)} && row.filters.some(f => f[0]==='user_id' && f[1]===${JSON.stringify(USER)}) && row.filters.some(f => f[0]==='version' && Number(f[1])===row.version-1))`);
    if(!filtersOk) fail('An update was not limited to this account and the previous version');
    if(blocked.length) fail('A request reached Supabase: '+blocked[0]);
    if(cdnRequests.length) fail('The page loaded the sign-in script instead of the in-memory client');

    if(failures.length){
      console.error(failures.length+' check(s) failed');
      process.exitCode = 1;
    }else{
      console.log('Autosave checks passed.');
      console.log('Applied versions:', versions.join(', '));
      console.log('Looking around did not write. Edits wrote ciphertext for one account, and a newer version was not overwritten.');
    }
  }finally{
    try{client?.ws.close();}catch{}
    chrome?.kill('SIGKILL');
    server.close();
    await sleep(300);
    await rm(profile, {recursive:true, force:true}).catch(() => {});
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
