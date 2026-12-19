const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function app() {
  class Element {
    constructor() { this.children=[]; this.dataset={}; this.value=''; this.hidden=false; this.fields=new Map(); }
    set textContent(value) { this.text=value; this.children=[]; }
    get textContent() { return this.text || ''; }
    set innerHTML(value) {
      this.html=value;
      for (const key of ['wake-panel', 'e2ee-panel', 'e2ee-phone', 'e2ee-edit']) this.querySelector('[data-'+key+']').hidden=true;
    }
    querySelector(selector) { if (!this.fields.has(selector)) this.fields.set(selector,new Element()); return this.fields.get(selector); }
    appendChild(child) { this.children.push(child); }
    insertBefore(child, before) { child.parent=this; this.children=this.children.filter(item=>item!==child); const i=this.children.indexOf(before); this.children.splice(i<0?this.children.length:i,0,child); }
    remove() { if (this.parent) this.parent.children=this.parent.children.filter(item=>item!==this); }
    removeAttribute() {} setAttribute() {} focus() {this.focused=true;} select() {this.selected=true;}
  }
  const elements=new Map(), copied=[];
  const get=id=>{if(!elements.has(id)) elements.set(id,new Element());return elements.get(id);};
  const scope=vm.createContext({console, setInterval(){},setTimeout(){},clearTimeout(){},
    navigator:{clipboard:{async writeText(text){copied.push(text);}}},
    localStorage:{getItem(){return null;},setItem(){},removeItem(){}},
    location:{protocol:'https:',host:'localhost'},
    document:{hidden:false,getElementById:get,createElement(){return new Element();},querySelectorAll(){return [];}},
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../app/static/console.js'),'utf8'),scope);
  vm.runInContext("state.token='owner'; renderDevices([{id:'dev_test',name:'Phone',status:'offline',connection_mode:'on_demand',wake_configured:true}]);",scope);
  const card=get('devices').children[0];
  scope.testCard=card;
  return {scope,card,copied,get,run:code=>vm.runInContext(code,scope)};
}

test('browser setup opens offline, follows availability and never pairs again', async () => {
  const a = app();
  const button = a.card.querySelector('[data-authorize]');
  const panel = a.card.querySelector('[data-e2ee-panel]');
  const field = a.card.querySelector('[data-e2ee-pin]');
  const hint = a.card.querySelector('[data-e2ee-availability]');
  button.dataset.authorize = '';
  button.closest = () => a.card;
  const click = () => a.get('devices').onclick({target: button});
  const requests = [];
  a.scope.postJson = url => requests.push(url);
  assert.match(a.card.html, /Autorizza questo browser/);
  await click();
  assert.equal(panel.hidden, false);
  assert.equal(field.focused, true);
  assert.match(hint.textContent, /Connetti/);
  field.value = 'draft';
  a.run("handleWsMessage({type:'device_changed',device:{...state.devices[0],status:'online'}})");
  assert.match(hint.textContent, /online/);
  assert.equal(panel.hidden, false);
  assert.equal(field.value, 'draft');
  a.run("handleWsMessage({type:'device_changed',device:{...state.devices[0],status:'in_session'}})");
  assert.match(hint.textContent, /chiudi/);
  await click();
  assert.equal(panel.hidden, true);
  a.run("handleWsMessage({type:'device_changed',device:{...state.devices[0],status:'revoked',revoked_at:'now'}})");
  assert.equal(a.card.querySelector('.browser-setup').hidden, true);
  assert.deepEqual(requests, []);
});

test('opening a session with no phone pin guides the user to authorization', async () => {
  const a = app();
  a.scope.crypto = {subtle: {}};
  a.scope.TextEncoder = TextEncoder;
  a.scope.DeviceAuth = {nonce: () => 'nonce'};
  a.scope.e2eeAccountId = () => 'owner';
  a.scope.RemotePocketE2EE = {identity: async () => ({}), getPin: async () => null};
  const field = a.card.querySelector('[data-password]');
  field.closest = () => a.card;
  field.value = 'test';
  await a.run("startDeviceSession('dev_test', testCard.querySelector('[data-password]'))");
  assert.equal(field.value, '');
  assert.equal(a.card.querySelector('[data-e2ee-panel]').hidden, false);
  assert.match(a.card.querySelector('[data-error]').textContent, /Non serve un nuovo codice/);
  assert.equal(a.run('state.pendingDevices.size'), 0);
});

test('pasting a complete phone fingerprint shows the value to verify and saves only those 64 digits', async () => {
  const a = app();
  const api = vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/static/e2ee.js'), 'utf8') + '\nRemotePocketE2EE', a.scope);
  const field = a.card.querySelector('[data-e2ee-pin]');
  const status = a.card.querySelector('[data-e2ee-status]');
  const pin = '0123456789abcdef'.repeat(4);
  const formatted = Array(4).fill('0123 4567 89ab cdef').join('\n');
  const longPaste = pin.toUpperCase().match(/../g).join(' :\u200B ');
  assert.ok(longPaste.length > 95);
  assert.match(a.card.html, /<textarea data-e2ee-pin\b/);
  assert.doesNotMatch(a.card.html, /data-e2ee-pin[^>]*maxlength/);
  const saved = [];
  a.scope.e2eeAccountId = () => 'owner';
  api.getPin = async () => null;
  api.pinDevice = async (owner, device, value) => saved.push(value);
  for (const paste of [pin, formatted, longPaste, '\u200e' + formatted + '\u200f',
    '\u2066' + pin.match(/..../g).join('\u00a0\r\n\u2060') + '\u2069', pin.slice(0, 9) + '\u00ad' + pin.slice(9)]) {
    field.value = paste;
    field.oninput();
    assert.equal(field.value, formatted);
    assert.match(status.textContent, /64 di 64/);
    assert.equal(saved.length, 0);
  }
  await a.run("saveDeviceTrust('dev_test', testCard)");
  assert.deepEqual(saved, [pin]);
  assert.equal(field.value, '');
  assert.equal(a.card.querySelector('[data-e2ee-saved]').textContent, api.formatFingerprint(pin));
});

test('partial, ambiguous or non-hex pastes stay editable and cannot replace a trusted phone', async () => {
  const a = app();
  const api = vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/static/e2ee.js'), 'utf8') + '\nRemotePocketE2EE', a.scope);
  a.scope.e2eeAccountId = () => 'owner';
  const field = a.card.querySelector('[data-e2ee-pin]');
  const button = a.card.querySelector('[data-e2ee-save]');
  const status = a.card.querySelector('[data-e2ee-status]');
  button.dataset.e2eeSave = 'dev_test';
  button.closest = () => a.card;
  const pin = 'ab12'.repeat(16);
  const previous = 'cd34'.repeat(16);
  let stored = previous;
  api.getPin = async () => stored;
  api.pinDevice = async (owner, device, value) => { stored = value; };
  let confirmations = 0;
  a.scope.RemotePocketUI = {confirmAction: async () => { confirmations++; return true; }};
  for (const [paste, message] of [
    [pin.slice(1), /63 di 64/], [pin + '0', /65 caratteri/], [pin + '\n' + pin, /128 caratteri/],
    [pin + ' '.repeat(40) + 'ab', /66 caratteri/],
    ['[14:02, 19/12/2026] Me: ' + pin, /senza nome/], [pin.slice(1) + 'O', /da A a F/],
    ['\u202e' + pin, /da A a F/], [' '.repeat(4097) + pin, /troppo lungo/],
  ]) {
    field.value = paste;
    field.oninput();
    assert.match(status.textContent, message);
    assert.equal(field.value, paste);
    await a.get('devices').onclick({target: button});
    assert.match(status.textContent, message);
    assert.equal(stored, previous);
    assert.equal(confirmations, 0);
  }
  field.value = '';
  field.oninput();
  assert.equal(status.textContent, '');
});

test('phone fingerprint is displayed separately and only replaced after a confirmed save', async () => {
  const a = app();
  const e2ee = vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/static/e2ee.js'), 'utf8') + '\nRemotePocketE2EE', a.scope);
  const field = a.card.querySelector('[data-e2ee-pin]');
  const saved = a.card.querySelector('[data-e2ee-saved]');
  const browser = a.card.querySelector('[data-e2ee-browser]');
  const button = a.card.querySelector('[data-e2ee-save]');
  button.dataset.e2eeSave = 'dev_test';
  button.closest = () => a.card;
  const save = () => a.get('devices').onclick({target: button});
  const load = () => a.run("loadDeviceTrust('dev_test', testCard)");
  const first = 'ab12'.repeat(16), second = 'cd34'.repeat(16), browserId = 'ef56'.repeat(16);
  let stored = null;
  a.scope.e2eeAccountId = () => 'owner';
  e2ee.identity = async () => ({browserId});
  e2ee.getPin = async () => stored;
  e2ee.pinDevice = async (owner, id, pin) => { stored = pin; };
  await load();
  field.value = first.toUpperCase();
  await save();
  assert.equal(stored, first);
  assert.equal(field.value, '');
  assert.equal(saved.textContent, e2ee.formatFingerprint(first));
  assert.equal(a.card.querySelector('[data-e2ee-phone]').hidden, false);
  assert.equal(a.card.querySelector('[data-e2ee-editor]').hidden, true);
  assert.equal(a.card.querySelector('[data-authorize]').textContent, 'Gestisci questo browser');
  const edit = a.card.querySelector('[data-e2ee-edit]');
  edit.dataset.e2eeEdit = '';
  edit.closest = () => a.card;
  await a.get('devices').onclick({target: edit});
  assert.equal(a.card.querySelector('[data-e2ee-editor]').hidden, false);

  saved.textContent = '';
  await load();
  assert.equal(field.value, '');
  assert.equal(saved.textContent, e2ee.formatFingerprint(first));
  field.value = e2ee.formatFingerprint(second);
  a.scope.RemotePocketUI = {confirmAction: async () => false};
  await save();
  assert.equal(stored, first);
  assert.equal(saved.textContent, e2ee.formatFingerprint(first));
  assert.equal(field.value, e2ee.formatFingerprint(second));
  a.scope.RemotePocketUI.confirmAction = async () => true;
  e2ee.pinDevice = async () => { throw new Error('Storage unavailable'); };
  await save();
  assert.equal(saved.textContent, e2ee.formatFingerprint(first));
  assert.equal(field.value, e2ee.formatFingerprint(second));
  e2ee.pinDevice = async (owner, id, pin) => { stored = pin; };
  await save();
  assert.equal(stored, second);
  assert.equal(saved.textContent, e2ee.formatFingerprint(second));
  assert.equal(field.value, '');
  assert.equal(browser.textContent, e2ee.formatFingerprint(browserId));
});

test('offline device offers SMS/Telegram wake while session remains disabled',()=>{
  const a=app();
  assert.equal(a.card.querySelector('[data-wake]').disabled,false);
  assert.equal(a.card.querySelector('[data-start]').disabled,true);
  assert.match(a.card.querySelector('[data-mode]').textContent,/su richiesta/);
});

test('manual command can be copied, expires and does not open a session',async()=>{
  const a=app();
  let sent;
  a.scope.postJson=async (url,body)=>{sent={url,body};return {message:'RPW1 signed test command',expires_at:new Date(Date.now()+600000).toISOString()};};
  await a.run("generateWakeMessage('dev_test',testCard)");
  assert.equal(sent.url,'/api/devices/dev_test/wake-message');
  assert.equal(a.card.querySelector('[data-wake-panel]').hidden,false);
  await a.run('copyWakeMessage(testCard)');
  assert.deepEqual(a.copied,['RPW1 signed test command']);
  assert.equal(a.card.querySelector('[data-start]').disabled,true);
  a.card.querySelector('[data-wake-panel]').dataset.expires='0';
  await a.run('copyWakeMessage(testCard)');
  assert.equal(a.copied.length,1);
  assert.match(a.card.querySelector('[data-wake-status]').textContent,/scaduto/);
});

test('presence event enables existing authenticated session flow and revoke clears command',async()=>{
  const a=app();
  a.run("handleWsMessage({type:'device_changed',device:{...state.devices[0],status:'online'}})");
  assert.equal(a.card.querySelector('[data-start]').disabled,false);
  a.card.querySelector('[data-wake-message]').value='signed command';
  a.run("handleWsMessage({type:'device_changed',device:{...state.devices[0],status:'revoked',revoked_at:'now'}})");
  assert.equal(a.card.querySelector('[data-wake]').disabled,true);
  assert.equal(a.card.querySelector('[data-wake-message]').value,'');
});

for (const status of ['online', 'offline']) {
  test('session end enables reopening only when the agent is online, even after a late HTTP list: '+status, async () => {
    const a = app();
    const start = a.card.querySelector('[data-start]');
    const draft = a.card.querySelector('[data-e2ee-pin]');
    draft.value = 'draft';
    a.run(`
      state.sessions.set('test', {sessionId:'test', deviceId:'dev_test'});
      testCard.querySelector('[data-error]').textContent = verificationNotice;
      handleWsMessage({type:'device_changed', device:{...state.devices[0], status:'in_session'}});
    `);
    assert.equal(a.card.querySelector('.status').textContent, 'In sessione');
    assert.equal(start.disabled, true);
    let finish;
    const stale = a.run('state.devices');
    a.scope.getJson = () => new Promise(resolve => { finish = resolve; });
    const refresh = a.run('refreshDevices()');
    a.scope.status = status;
    a.run(`
      handleWsMessage({type:'session_end',sessionId:'test',reason:'user_closed'});
      handleWsMessage({type:'device_changed',device:{...state.devices[0],status}});
    `);
    assert.equal(a.card.querySelector('[data-error]').textContent, '');
    assert.equal(a.card.querySelector('.status').textContent, status === 'online' ? 'Online' : 'Offline');
    assert.equal(start.disabled, status !== 'online');
    finish({devices: [...stale, {id:'other', name:'Second phone', status:'offline'}]});
    await refresh;
    assert.equal(a.run("state.devices.find(d=>d.id==='dev_test').status"), status);
    assert.equal(a.run('state.devices.length'), 2);
    assert.equal(start.disabled, status !== 'online');
    assert.equal(draft.value, 'draft');
  });
}

test('late wake generation after logout cannot restore a command',async()=>{
  const a=app();
  let resolve;
  a.scope.postJson=()=>new Promise(done=>{resolve=done;});
  const pending=a.run("generateWakeMessage('dev_test',testCard)");
  a.run("state.authEpoch++; state.token=''; state.devices=[];");
  resolve({message:'do not display',expires_at:new Date(Date.now()+600000).toISOString()});
  await pending;
  assert.equal(a.card.querySelector('[data-wake-message]').value,'');
});

test('clipboard failure selects the message for manual copying',async()=>{
  const a=app();
  a.card.querySelector('[data-wake-message]').value='signed command';
  a.card.querySelector('[data-wake-panel]').dataset.expires=String(Date.now()+60000);
  a.scope.navigator.clipboard.writeText=async()=>{throw new Error('denied');};
  await a.run('copyWakeMessage(testCard)');
  assert.equal(a.card.querySelector('[data-wake-message]').selected,true);
});

function clickDelete(a) {
  const button=a.card.querySelector('[data-delete-device]');
  button.dataset.deleteDevice='dev_test';
  button.closest=()=>a.card;
  return a.get('devices').onclick({target:button});
}

for (const status of ['offline','online','in_session','revoked']) {
  test('confirmed deletion removes a '+status+' device only after approval',async()=>{
    const a=app(), calls=[];
    a.scope.status=status;
    a.run("renderDevices([{...state.devices[0],status,revoked_at:status==='revoked'?'now':null}])");
    if (status==='revoked') {
      assert.equal(a.card.querySelector('[data-device-settings]').open,true);
      assert.equal(a.card.querySelector('[data-edit-device]').hidden,true);
      assert.equal(a.card.querySelector('.device-actions').hidden,true);
    }
    a.scope.requestJson=async (...args)=>calls.push(args);
    let prompt;
    a.scope.RemotePocketUI={confirmAction:async (...args)=>{prompt=args;return false;}};
    await clickDelete(a);
    assert.match(prompt[0],/Phone/);
    assert.match(prompt[1],/storico/);
    assert.equal(calls.length,0);
    assert.equal(a.get('devices').children.length,1);
    a.scope.RemotePocketUI.confirmAction=async()=>true;
    await Promise.all([clickDelete(a),clickDelete(a)]);
    assert.deepEqual(calls,[['/api/devices/dev_test','DELETE']]);
    assert.equal(a.get('devices').children.length,0);
  });
}

test('delete event clears pending work, session and pin and ignores stale presence',async()=>{
  const a=app(), pins=[];
  let closed=0;
  a.scope.closeMedia=()=>closed++;
  a.scope.e2eeAccountId=()=> 'owner';
  a.scope.RemotePocketE2EE={forgetPin:async (...args)=>pins.push(args)};
  a.run(`
    const stale = state.devices;
    state.pendingDeviceAuth.set('dev_test',{key:'test'});
    state.pendingDevices.add('dev_test');
    state.pendingWakes.add('dev_test');
    state.sessions.set('test',{sessionId:'test',deviceId:'dev_test',e2ee:{close:closeMedia}});
    handleWsMessage({type:'device_deleted',deviceId:'dev_test'});
    handleWsMessage({type:'device_deleted',deviceId:'dev_test'});
    handleWsMessage({type:'device_list',devices:stale});
    handleWsMessage({type:'device_changed',device:stale[0]});
  `);
  await Promise.resolve();
  assert.equal(a.run('state.pendingDeviceAuth.size+state.pendingDevices.size+state.pendingWakes.size+state.sessions.size'),0);
  assert.equal(closed,1);
  assert.deepEqual(pins,[['owner','dev_test']]);
  assert.equal(a.get('devices').children.length,0);
});

test('failed deletion leaves device available and logout cancels confirmation',async()=>{
  const a=app();
  let calls=0;
  a.scope.RemotePocketUI={confirmAction:async()=>true};
  a.scope.requestJson=async()=>{calls++;throw {status:429};};
  await clickDelete(a);
  assert.match(a.card.querySelector('[data-error]').textContent,/Troppe richieste/);
  assert.equal(a.card.querySelector('[data-delete-device]').disabled,false);
  const pending=clickDelete(a);
  a.run("state.authEpoch++;state.token='';");
  await pending;
  assert.equal(calls,1);
  assert.equal(a.get('devices').children.length,1);
});
