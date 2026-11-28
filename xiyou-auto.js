#!/usr/bin/env node
/*
 * xiyou-auto.js  —  auto-complete 西柚英语 read-aloud homework, unified for 3 exercise types.
 *
 * It auto-DETECTS which reading screen is open and drives its Vue component directly via CDP.
 * The core trick is the same for all types: start the ~N-second mic record window via the
 * component's record method, then replay the item's correct pronunciation MP3 into the virtual
 * mic (CABLE Input -> CABLE Output) until the record window ends, then advance to the next item.
 *
 * The three exercise types and how we drive them:
 *   -----------------------------------------------------------------------
 *   类型          component      record()            audio source                              advance
 *   -----------------------------------------------------------------------
 *   word  单词    readingLoudlyV2  egStartRecord()  list[listIndex].enPronunciation           nextList()
 *   sentence  句   accentDetail     startRecord()     process.infoData.audioURL               goNext()
 *   text  课文    read             egStartRecord()   textParagraphList[curIndex].audioUrl      handleNext()
 *   follow 逐句跟读 followV2        egStartRecord()   TTS(本句 originalText)                  nextFlow()/submit()
 *   -----------------------------------------------------------------------
 *
 * Because it re-detects the component on every iteration (rather than assuming one type),
 * it also FREELY RESUMES: if you pause / exit and re-enter an exercise, running it again
 * continues from the current position instead of restarting.
 *
 * PREREQS:
 *   1. VB-Cable installed; default mic = "CABLE Output"; default render = "CABLE Input".
 *   2. Client running with --remote-debugging-port, logged in.
 *   3. xiaoyou-audio.exe built; config.json present.
 *
 * Usage:
 *   node xiyou-auto.js status     -> detect type + show current item / recording state
 *   node xiyou-auto.js run [n]    -> read the next n items (default 1) then stop
 *   node xiyou-auto.js runall     -> read all items until the exercise submits
 *   node xiyou-auto.js watch      -> keep looping; auto-read any exercise that opens (resume-safe)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

// ---- Configuration ----
const CONFIG_PATH = path.join(__dirname, 'config.json');
let CFG = {};
try { CFG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) { console.error('could not read config.json: ' + e.message); process.exit(1); }

const PORT = CFG.port || 9222;
// Tracks whether we've completed the reading part of a unitWordListV2 group, so the next
// time we land back on that screen we auto-open the word-choice (看义选词) part instead.
let readDone = false;
// The scoring engine (engine.js) connects a WebSocket lazily; on the FIRST record in a session
// it may not be ready yet, so the first word's recording can be silent (score 0). We give the
// first record a longer warm-up wait.
let didFirstRecord = false;
// Tracks progress through the paperDetail (作业四) sub-exercises so watch re-enters the NEXT menu
// (模仿朗读/角色扮演/故事复述) instead of redoing the first one every time.
let detailMenuIdx = 0;
// 趣味配音首次进入时若 app 已自动跳到后面句子，需要回退到第0句补录一次(仅一次，避免循环)。
let dubBackDone = false;
// 趣味配音全部句子录完后标志，用于触发提交/避免重复重录最后一句。
let dubDone = false;
// 当前配音的稳定标识(背景音频URL+句数)。切换到另一个配音时重置上面两项，修复"第二次趣味配音无法录音"。
let dubKey = '';
const DETAIL_MENU_NAMES = ['模仿朗读', '角色扮演', '故事复述'];
const DEBUG = (CFG.cdpUrl || 'http://127.0.0.1') + ':' + PORT;
const APP_PREFIX = CFG.appUrlPrefix || 'https://student.xiyouyingyu.com';
const MIC_DEVICE = CFG.micDevice || 'CABLE Output';
const PLAY_DEVICE = CFG.playDevice || 'CABLE Input';
const AUDIO = path.resolve(__dirname, CFG.audioToolExe || 'audio-tool/bin/Release/net6.0/xiaoyou-audio.exe');
const CACHE = path.resolve(__dirname, CFG.cacheDir || 'audio-cache');
const MAX_WINDOW_MS = (CFG.replayMaxMs || 25) * 1000;   // generous for 10-25s windows
// Safety net: a single audio replay/playback must never block the loop indefinitely (one bad / huge
// audio would otherwise stall the whole exercise). It still yields for a real, full-length playback.
const FETCH_TIMEOUT_MS = (CFG.fetchTimeoutMs || 20000); // audio download timeout (ensureAudio)
// Wall-clock cap for one playAudio call. MUST be >= the longest legitimate reading: a 课文/模仿朗读段落
// model audio can be ~116s (e.g. 2.8MB). The old 45s default cut such a long audio at 45s, so the script
// stopRecord'd after only the first 45s -> the latter half ("后半段") was never recorded -> score 0.
const REPLAY_TIMEOUT_MS = (CFG.replayTimeoutMs || 240000); // allow up to a 4-min passage to play fully
const TTS_TIMEOUT_MS = (CFG.ttsTimeoutMs || 120000);      // wall-clock cap for the PowerShell TTS render (长课文需较长)
// A CDP Runtime.evaluate can silently hang when the app's page is briefly busy (e.g. right after a
// record step). Without a bound that would stall the whole loop forever (the "作业四卡死" symptom).
const EVAL_TIMEOUT_MS = (CFG.evalTimeoutMs || 20000);    // wall-clock cap for one CDP evaluate call

if (!fs.existsSync(AUDIO)) { console.error('audio tool not found: ' + AUDIO); process.exit(1); }
if (!fs.existsSync(CACHE)) fs.mkdirSync(CACHE, { recursive: true });

// ---- Local log file ----
// Every message printed by the script (console.log/warn/error/info) is ALSO appended to a dated log
// in ./logs/ (e.g. logs/xiyou-auto-2026-08-29.log), so a run can be inspected after the fact even if
// the console/terminal was closed. Set "logDir" in config.json to change the folder, or "logFile":false
// to disable.
const LOG_DIR = path.resolve(__dirname, CFG.logDir || 'logs');
const LOG_FILE = CFG.logFile === false ? null : path.join(LOG_DIR, 'xiyou-auto-' + new Date().toISOString().slice(0, 10) + '.log');
if (LOG_FILE) {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (e) {}
  const stamp = () => new Date().toISOString();
  function teed(kind, args) {
    try {
      const line = '[' + stamp() + '] [' + kind.toUpperCase() + '] ' + args.map(a => (typeof a === 'string') ? a : (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ') + '\n';
      fs.appendFileSync(LOG_FILE, line);
    } catch (e) {}
  }
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  console.log  = (...a) => { teed('log', a);   orig.log(...a); };
  console.warn = (...a) => { teed('warn', a);  orig.warn(...a); };
  console.error= (...a) => { teed('error', a); orig.error(...a); };
  console.info = (...a) => { teed('info', a);  orig.info(...a); };
}

const wait = ms => new Promise(r => setTimeout(r, ms));
function httpGet(url) { return new Promise((res, rej) => http.get(url, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => res(b)); }).on('error', rej)); }
async function listTargets() { return JSON.parse(await httpGet(DEBUG + '/json')); }
let nextId = 1;
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); } });
    ws.addEventListener('open', () => resolve({ ws, call(method, params) { const id = nextId++; return new Promise((res, rej) => { pending.set(id, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id, method, params: params || {} })); }); } }));
    ws.addEventListener('error', reject);
  });
}
async function pickTarget() {
  const ts = await listTargets();
  const app = ts.find(t => (t.url || '').startsWith(APP_PREFIX));
  if (app) return app;
  const iframe = ts.find(t => t.type === 'iframe');
  if (iframe) return iframe;
  // No real app iframe yet — do NOT attach to the shell page (file://...index.html); wait for it.
  return ts.find(t => (t.url || '').includes('student.')) || null;
}
let cdp;
async function client() {
  if (cdp) return cdp;
  let t = null;
  for (let i = 0; i < 40 && !t; i++) {           // wait up to 40s for the real app iframe (not the shell page)
    try { t = await pickTarget(); } catch (_) { t = null; }
    if (!t) await wait(1000);
  }
  if (!t) throw new Error('app iframe not loaded — is the client logged in / did the web content load?');
  cdp = await connect(t.webSocketDebuggerUrl);
  await cdp.call('Runtime.enable');
  // Grant microphone permission so the app can record without a prompt (first-run fix).
  try { await cdp.call('Browser.grantPermissions', { permissions: ['audioCapture'], origin: APP_PREFIX }); } catch (e) {
    try { await cdp.call('Browser.grantPermissions', { permissions: ['audioCapture', 'microphone'], origin: APP_PREFIX }); } catch (e2) {}
  }
  return cdp;
}
async function evaluate(code) {
  // Bounded so a busy/blocked page can't stall the loop forever; the caller catches the timeout error.
  const r = await Promise.race([
    cdp.call('Runtime.evaluate', { expression: code, returnByValue: true, awaitPromise: true }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('evaluate timeout (' + EVAL_TIMEOUT_MS + 'ms)')), EVAL_TIMEOUT_MS))
  ]);
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
  return r.result && r.result.value;
}

// Non-invasive audio routing: we do NOT change the OS default mic / speaker (other apps are
// unaffected). Instead we inject a getUserMedia override into the Xiyou page so that the app's
// microphone records from the virtual cable (CABLE Output) only. We play the downloaded correct
// pronunciation to CABLE Input all along, which surfaces on CABLE Output = the app's mic.
// This way no system audio is captured and other apps keep their real devices.
async function ensureCableMic() {
  if (!CFG.useCableMicOverride) return;   // disabled -> caller handles defaults manually
  const cableName = CFG.cableMicDevice || 'CABLE Output';
  // 1) resolve the cable device id from the page's enumerateDevices
  let cableId = null;
  try {
    cableId = await evaluate(`(async function(){var ds=await navigator.mediaDevices.enumerateDevices();var m=ds.filter(function(d){return d.kind==='audioinput' && ${JSON.stringify(cableName)}.toLowerCase()===(d.label||'').toLowerCase()|| (d.label||'').toLowerCase().indexOf(${JSON.stringify(cableName).toLowerCase()})>=0;});return m.length?m[0].deviceId:null;})()`);
  } catch (e) { cableId = null; }
  if (!cableId) { console.log('   [audio] cable mic override: ' + cableName + ' not found; skipping.'); return; }
  // 2) wrap getUserMedia to force the audio input to the cable device
  const script = `
    (function(){
      var cableId = ${JSON.stringify(cableId)};
      var md = navigator.mediaDevices;
      if (!md || md.__cableWrap) return;
      var orig = md.getUserMedia.bind(md);
      md.getUserMedia = function(constraints){
        var c = constraints || {};
        if (c.audio === undefined || c.audio === true) { c = { audio: { deviceId: { exact: cableId } } }; }
        else if (c.audio && typeof c.audio === 'object') { c.audio.deviceId = { exact: cableId }; }
        return orig(c);
      };
      md.__cableWrap = true;
    })()
  `;
  await evaluate(script);
  // 3) persist across reloads
  try { await cdp.call('Page.addScriptToEvaluateOnNewDocument', { source: script }); } catch (e) {}
  console.log('   [audio] cable mic override active -> ' + cableName);
}

async function detect() {
  // Try all three reading components in order, return a snapshot of the active exercise.
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    function rec(c){return !!c.egRecordState;}
    var w=find('readingLoudlyV2');
    if(w){var cur=w.list[w.listIndex]||{};return {type:'word',found:true,index:w.listIndex,total:w.list.length,text:cur.name||'',audioUrl:cur.enPronunciation||'',recording:rec(w),windowSec:10};}
    var s=find('accentDetail');
    if(s){var p=s.process||{},i=p.infoData||{},om=p.oralTypeModel||{};return {type:'sentence',found:true,index:s.seq+1,total:s.num||0,text:om.refText||i.showTxt||'',audioUrl:i.audioURL||'',recording:rec(s),windowSec:i.timeCount||15};}
    // Homework-4 (听说同步 / 必修第一册阶段训练) is driven by paperDetail: a multi-step state machine
    // where each step has a processTypeId (0=录音提示,1/2=播放,3=等待,4=录音作答,5=播放视频,...).
    // Only the record step (4) actually captures audio; the rest just need to be advanced through.
    var d=find('paperDetail');
    if(d){var dproc=d.process||{},dod=dproc.infoData||{},dotm=dproc.oralTypeModel||{};var dstep=dproc.processTypeId;
      var dtotal=0; try{dtotal=(d.list&&d.list[d.menuIndex]&&d.list[d.menuIndex].smallList[d.smallIndex].processList||[]).length;}catch(e){}
      return {type:'details',found:true,sub:dproc.processTypeId,menu:d.menuIndex,index:d.seq,total:dtotal,
        text:String(dod.showTxt||dotm.refText||'').slice(0,80),audioUrl:dod.audioURL||'',recording:rec(d),windowSec:d.totalTime||dod.timeCount||0};}
    var r=find('read');
    if(r){var cp=r.currentParagraph||{},pl=r.textParagraphList||[];var url=cp.audioUrl||(pl[0]&&pl[0].audioUrl)||'';var win=Math.ceil((cp.sectionEndTime||0)-(cp.sectionBeginTime||0));if(!win||win<10)win=(r.duration||30);return {type:'text',found:true,index:r.curIndex,total:pl.length,text:(cp.originalText||'').slice(0,60),audioUrl:url,recording:rec(r),windowSec:win};}
    // 课文听读(新)·逐句跟读 (followV2): each sentence is an independent record window driven by
    // egStartRecord(curLibItem, index) (coreType en.sent.score, window=1.5×duration). Results land in
    // libList[i].ext asynchronously; submit unlocks (submitDisable=false) only when EVERY sentence has ext.
    // Progress persists in localStorage (restoreProgress), so resume works automatically.
    var fv=find('followV2');
    if(fv){var fl=fv.libList||[],fi=fv.btnShowIndex||0,fext=0;for(var fz=0;fz<fl.length;fz++){if(fl[fz]&&fl[fz].ext)fext++;}
      var fcur=fl[fi]||{};
      return {type:'follow',found:true,index:fi,total:fl.length,doneCount:fext,text:(fcur.originalText||'').slice(0,60),recording:rec(fv),windowSec:Math.ceil(1.5*(fcur.duration||5))};}
    // 课文听读(新)菜单页 (originalTextV2): intermediate practice-type menu — auto-click 去完成 to enter followV2.
    var ot2=find('originalTextV2');
    if(ot2){return {type:'follow-prep',found:true,recording:false};}
    var ch=find('chooseTranslateV2');
    if(ch){var it=ch.list[ch.listIndex]||{};var ct=it.chooseTitleType||{};var ot=ct.optionsTypeList||[];var ci=-1;for(var oi=0;oi<ot.length;oi++){if(ot[oi].answer){ci=oi;break;}}return {type:'choice',found:true,index:ch.listIndex,total:(ch.list||[]).length,text:it.name||'',answerIndex:ci,optionCount:ot.length,recording:false};}
    // 作业二 趣味配音 (DubbingIndex): the student dubs a video line by line; the lines are the
    // English sentences in dubDetail.originalText (newline-separated). Record via egStartRecord,
    // finalize+score via EngineEvaluat.stopRecord(), advance via nextSentence().
    var db=find('DubbingIndex');
    if(db){var ddd=db._data||{},dddeta=ddd.dubDetail||{},didx=ddd.sentenceIndex||0;
      var sents=dddeta.sentences||[];
      var dline = sents[didx] ? (sents[didx].originalText||'') : '';
      if(!dline){ var dlines=String(dddeta.originalText||'').split(/\\n/).map(function(s){return s.trim();}).filter(Boolean); dline=dlines[didx]||''; }
      return {type:'dub',found:true,index:didx,total:(sents.length||0),text:dline,audioUrl:(dddeta.backgroundAudioUrl||''),recording:!!ddd.egRecordState,windowSec:(dddeta.videoDuration||36),menu:0};}
    // List screens: only auto-navigate WITHIN a homework the user already opened.
    // We do NOT auto-open whole homework items from bagList (the user picks which homework),
    // which prevents "forcibly opening a homework / looping".
    // 趣味配音准备页 (FunDubbing, 含「开始配音」按钮): auto-click 开始配音 to enter DubbingIndex.
    var fdp=find('FunDubbing');
    if(fdp){return {type:'dub-prep',found:true,recording:false};}
    var al=find('accentList');
    if(al){return {type:'enter',found:true,enter:'accentList',recording:false};}
    var uw=find('unitWordListV2');
    if(uw){return {type:'enter',found:true,enter:'unitWordListV2',recording:false};}
    // Homework detail list (bagList) for the paperDetail homework: re-enter the exercise to continue.
    var bg=find('bagList');
    if(bg){return {type:'enter',found:true,enter:'bagList',recording:false};}
    // Score report (paperScore): after clicking 再做一次 we land here; click a 重做 to re-enter.
    var ps=find('paperScore');
    if(ps){return {type:'enter',found:true,enter:'paperScore',recording:false};}
    return {type:null,found:false};
  })()`);
}
// Start the record window for whichever reading component is open. The app's audio engine
// (engine.js) connects a WebSocket lazily; on a cold start the first egStartRecord can throw
// "Failed to construct 'WebSocket': The URL 'en.word.score?...' is invalid." (base URL not ready).
// We retry a few times with a short wait so the engine's websocket initializes.
async function startRecord() {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await evaluate(`(function(){
        function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
        var w=find('readingLoudlyV2'); if(w){w.egStartRecord();return 'word';}
        var s=find('accentDetail'); if(s){s.startRecord();return 'sentence';}
        // paperDetail (homework-4): the record step (processTypeId 4) — the app's readList() may have
        // already started egStartRecord(); start it again only if not already recording.
        var d=find('paperDetail'); if(d){ if(!d.egRecordState && d.process && d.process.processTypeId===4 && typeof d.egStartRecord==='function'){ d.egStartRecord(d.process, d.process.infoData.timeCount||10); } return 'details'; }
        // followV2 (逐句跟读): egStartRecord(curLibItem, index) — the index is the sentence position used
        // by the result callback to store libList[index].ext. Start only when not already recording.
        var fv=find('followV2'); if(fv){ if(!fv.egRecordState && typeof fv.egStartRecord==='function'){ fv.egStartRecord(fv.libList[fv.btnShowIndex||0], fv.btnShowIndex||0); } return 'follow'; }
        var r=find('read'); if(r){r.egStartRecord();return 'text';}
        return null;
      })()`);
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      if (/WebSocket|en\.word\.score/i.test(msg)) {
        console.log('   engine WebSocket not ready yet; retrying startRecord (' + (attempt + 1) + '/5)...');
        await wait(1200);
        continue;
      }
      throw e;
    }
  }
  throw new Error('could not start record after retries (engine websocket did not initialize)');
}
async function recording() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var w=find('readingLoudlyV2'); if(w)return !!w.egRecordState;
    var s=find('accentDetail'); if(s)return !!s.egRecordState;
    var d=find('paperDetail'); if(d)return !!d.egRecordState;
    var fv=find('followV2'); if(fv)return !!fv.egRecordState;
    var r=find('read'); if(r)return !!r.egRecordState;
    return false;
  })()`);
}
async function advance() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var w=find('readingLoudlyV2'); if(w){if(typeof w.nextList==='function'){w.nextList();return 'word';}}
    var s=find('accentDetail');
    if(s){
      // accentDetail's goNext() is gated by egRecordState/spinning: it is a no-op unless the engine
      // has finished uploading + scoring the previous sentence (its async callback clears those flags).
      // An immediate goNext after stopRecord() therefore often does nothing -> "句子朗读无法自动结束".
      // Loop a bounded few times, waiting for the flags to clear, then goNext() until the sentence
      // index (seq+smallIndex) actually advances. Also handle the last sentence: nextFlow() returns
      // early there, so we must trigger the submit via paperAnswer() (all recorded -> out()/paperAnswer()).
      var snapIdx = s.smallIndex + ':' + s.seq;
      var tries = 0;
      while (tries++ < 4) {
        if (typeof s.goNext === 'function') { s.goNext(); }
        if ((s.smallIndex + ':' + s.seq) !== snapIdx) { return 'sentence-advanced'; }
        // Check flags that block goNext: if still spinning/recording, wait a bit (outside this fn can't
        // await, so we return a special marker telling the loop to wait before re-trying).
        return 'sentence-pending';
      }
      return 'sentence-advanced';
    }
    var d=find('paperDetail');
    if(d){
      // Homework-4 paperDetail multi-step machine. Non-record steps (processTypeId != 4) advance via
      // goNext(). The record step (4) is special: after processItem() replayed the model audio and
      // stopped the record, the app's goNext() sets saveRecordAnswer and awaitRecordSave() waits for the
      // async upload to clear it, then calls nextFlow(). Repeated goNext() while loading/saveRecordAnswer
      // is still set can leave 'loading' stuck true (which then gates goNext and stalls the exercise).
      // So for a record step we do NOT nudge goNext(); we unstick 'loading' when it's clearly finished
      // (saveRecordAnswer cleared + a score already recorded) and let nextFlow() advance.
      var dpt = d.process ? d.process.processTypeId : null;
      if (dpt === 4) {
        if (d.loading && !d.saveRecordAnswer && (d.answerData||[]).length > 0) { d.loading = false; }
        return 'details-record';
      }
      if (typeof d.goNext === 'function') { d.goNext(); }
      return 'details';
    }
    var r=find('read'); if(r){if(typeof r.handleNext==='function'){r.handleNext();return 'text';}}
    var ch=find('chooseTranslateV2'); if(ch){if(typeof ch.nextList==='function'){ch.nextList();return 'choice';}}
    // followV2 (逐句跟读): nextFlow() 仅在未到最后一句时推进 btnShowIndex；最后一句返回不动(由 submit 收尾)。
    var fv=find('followV2');
    if(fv){ if(typeof fv.nextFlow==='function'){ fv.nextFlow(); return 'follow'; } return 'follow-stuck'; }
    // 趣味配音 (DubbingIndex): advance to the next sentence, and rewind the video to that segment's start
    // (kept paused) so the app is positioned at the NEXT sentence (avoids the app auto-advancing past it).
    var db=find('DubbingIndex');
    if(db){
      // 记录推进前后的句序。app 的 nextSentence() 到最后一个"可录"句后不再前进(该句已录完，需点提交)，
      // 因此用"句序是否变化"判定是否已到最后一句，避免依赖脆弱的 index>=total-1。
      var a0=db._data||{}, idx0=a0.sentenceIndex||0;
      if(typeof db.nextSentence==='function'){ try{ db.nextSentence(); }catch(e){} }
      var a=db._data||{}, nidx=a.sentenceIndex||0;
      var ns=(a.dubDetail&&a.dubDetail.sentences&&a.dubDetail.sentences[nidx]);
      var v=document.querySelector('video');
      if(v){ try{ v.pause(); if(ns && ns.sectionBeginTime!=null){ v.currentTime=ns.sectionBeginTime; } }catch(e){} }
      return (nidx > idx0) ? 'dub-advanced' : 'dub-stuck';
    }
    return null;
  })()`);
}
// After the LAST recorded sentence, accentDetail's goNext/nextFlow() returns early and does not submit.
// Trigger the submit directly: if every sentence has been recorded (answerList length == total) the
// component is in the "submit" state and paperAnswer() posts the result. Returns true if submit fired.
async function submitSentence() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var s=find('accentDetail'); if(!s) return false;
    var total=(s.answerLength||0);
    var done=(s.answerList||[]).length;
    var isLastSmall=(s.questions && s.questions.smallList)
      ? (s.smallIndex+1 === s.questions.smallList.length && s.seq+1 === s.questions.smallList[s.smallIndex].processList.length)
      : false;
    if (!isLastSmall) return false;                       // not the last sentence yet -> nothing to submit
    if (typeof s.paperAnswer === 'function' && s.answerList && s.answerList.length > 0) {
      s.spinning = true;
      s.paperAnswer();
      return true;
    }
    return false;
  })()`);
}
// Auto-enter a runnable exercise from a list screen (the user lands on these when they open homework).
async function enterFromList(kind) {
  const rd = readDone;   // capture Node-side flag so it's available inside the page JS below
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var kind=${JSON.stringify(kind)};
    var readDone=${JSON.stringify(rd)};
    if(kind==='accentList'){ var a=find('accentList'); if(a&&a.list&&a.list.length&&typeof a.detail==='function'){a.detail(0);return 'accentList->detail';} }
    if(kind==='unitWordListV2'){
      // 该项作业(作业详情)的内容包含两部份：朗读单词 + 看义选词。直接检测各部分按钮是
      // "再做一次"(已完成)还是"去完成"(未完成)：只点"去完成"。先做"朗读单词"，做完(返回本页后)
      // 接着做"看义选词"，两项都"再做一次"则整项完成 -> done-or-none。
      function partBtn(label){
        var row=[...document.querySelectorAll('*')].find(function(e){var t=(e.innerText||'').trim();return t===label&&e.children.length===0;});
        if(!row) return null;
        var card=row;
        for(var i=0;i<6&&card;i++){ card=card.parentElement; if(card){
          var b=card.querySelector('.btn')||[...card.querySelectorAll('div,span,button')].find(function(x){var t=(x.innerText||'').trim();return t==='去完成'||t==='再做一次';});
          if(b) return b;
        }}
        return null;
      }
      function openNotDone(label, ret){
        var b=partBtn(label);
        if(b && (b.innerText||'').trim()==='去完成'){ b.click(); return ret; }
        return null;
      }
      var r=openNotDone('朗读单词','unitWordListV2->read');
      if(r) return r;
      var c=openNotDone('看义选词','unitWordListV2->choice');
      if(c) return c;
      return 'unitWordListV2->done-or-none';   // 两部分都已"再做一次" -> 整项完成
    }
    if(kind==='bagList'){
      // 作业详情：里面含多项内容(单词/句子/课文/趣味配音等，题目类型可不同)，可能有"去完成"项。
      // 通用机制：依次点开「去完成」项，每一项由 detect() 识别题型后自动完成；没有"去完成"即全部完成。
      function leaf(t){return [...document.querySelectorAll('*')].filter(function(e){return e.children.length===0 && (e.innerText||'').trim()===t;});}
      var goBtn=leaf('去完成');
      if(goBtn.length){ goBtn[0].click(); return 'bagList->go'; }
      return 'bagList->done-or-none';   // 全部"再做一次" -> 整项完成，不重做(避免循环)
    }
    return null;
  })()`);
}
// When on the paperScore report after clicking 再做一次, click the 重做 button of the target
// sub-exercise to re-enter paperDetail at that menu. targetName is one of 模仿朗读/角色扮演/故事复述.
// Returns true if a 重做 was clicked.
async function enterPaperScore(targetName) {
  return evaluate(`(function(){
    function leaf(t){return [...document.querySelectorAll('*')].filter(function(e){return e.children.length===0 && (e.innerText||'').trim()===t;});}
    var redo=leaf('重做');
    if(!redo.length) return false;
    var target=${JSON.stringify(targetName||'')};
    // find the 重做 whose ancestor row mentions targetName
    for(var i=0;i<redo.length;i++){ var el=redo[i], row=el; for(var k=0;k<8&&row;k++){ row=row.parentElement; if(row && target && (row.innerText||'').indexOf(target)>=0){ el.click(); return true; } } }
    // fallback: if no target matched, take the FIRST 重做 (avoids getting stuck)
    redo[0].click();
    return true;
  })()`);
}
// For the word-choice exercise: pick the correct option (the one with answer=true).
async function chooseAnswer() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var ch=find('chooseTranslateV2');
    if(!ch) return null;
    var it=ch.list[ch.listIndex]||{};
    var ot=(it.chooseTitleType||{}).optionsTypeList||[];
    for(var i=0;i<ot.length;i++){ if(ot[i].answer){ if(typeof ch.chooseOptions==='function') ch.chooseOptions(ch.listIndex, i); return {picked:i, text:ot[i].text}; } }
    return null;
  })()`);
}

function slug(w) { return (w || '').trim().replace(/[^a-zA-Z0-9]+/g, '_').slice(0, 60); }
function hashUrl(u) {   // short stable hash of the audio url so each word's file is distinct
  let h = 0; const s = String(u || '');
  for (let i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) >>> 0; }
  return h.toString(36);
}
// 去除会干扰语音合成/评分匹配的特殊字符：还原 HTML 实体、去掉残留标签，仅保留 字母/数字/中日韩/常用标点/空白。
// 解决个别句子因含引号/$/反引号/emoji/符号等导致 TTS 失败或朗读异常而 0 分。
function sanitizeForTts(t) {
  if (!t) return '';
  let s = String(t)
    .replace(/&(?:quot|amp|lt|gt|apos);/g, m => ({ '&quot;': '"', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&apos;': "'" }[m] || m))
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)))
    .replace(/<[^>]*>/g, ' ');
  s = s.replace(/[^a-zA-Z0-9\u4e00-\u9fff\u3040-\u30ff\u3000-\u303f\s.,!?;:'"()%&@_-]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}
function cachePath(key) { return path.join(CACHE, slug(key) + '.mp3'); }
async function ensureAudio(key, url) {
  if (!url) return null;
  const f = cachePath(key);
  if (fs.existsSync(f) && fs.statSync(f).size > 0) return f;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: ac.signal });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length === 0) return null;
    fs.writeFileSync(f, buf);
    return f;
  } catch (e) {
    return null;           // failed / timed out / aborted -> caller falls back gracefully
  } finally {
    clearTimeout(timer);
  }
}
// Replay the audio into the loopback mic. On Windows we use the bundled xiaoyou-audio.exe
// (plays to a virtual device, e.g. CABLE Input -> CABLE Output). For other platforms
// (e.g. macOS with BlackHole), set "replayCmd" in config.json to a template like
//   "afplay %f"        (play to the default output; route it into BlackHole loopback)
//   "ffplay -nodisp -loglevel quiet -f lavfi -i %f"
// where %f is the audio file path. The env var XIYOU_REPLAY_CMD overrides config too.
function playAudio(mp3) {
  const cmdTpl = process.env.XIYOU_REPLAY_CMD || CFG.replayCmd || null;
  const p = cmdTpl
    ? new Promise(res => execFile('sh', ['-c', cmdTpl.replace(/%f/g, mp3)], () => res()))
    : new Promise(res => execFile(AUDIO, ['play', PLAY_DEVICE, mp3], () => res()));
  // Never let a replay block the loop forever; bound it, but let a normal full-length playback finish.
  return Promise.race([p, new Promise(res => setTimeout(res, REPLAY_TIMEOUT_MS))]);
}

async function stopRecord() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    try{
      var w=find('readingLoudlyV2'); if(w&&w.egRecordState){
        // The word component has no .stopRecord(); stop via the engine so egRecordState clears
        // and nextList() (guarded by egRecordState) is allowed to advance.
        if(typeof w.stopRecord==='function') w.stopRecord();
        else if(w.EngineEvaluat&&typeof w.EngineEvaluat.stopRecord==='function') w.EngineEvaluat.stopRecord();
        return true;
      }
      var s=find('accentDetail'); if(s&&s.egRecordState){if(typeof s.stop==='function'){s.stop();}else if(typeof s.stopRecord==='function'){s.stopRecord();}return true;}
      var d=find('paperDetail'); if(d&&d.egRecordState){if(typeof d.stop==='function'){d.stop();}else if(d.EngineEvaluat&&typeof d.EngineEvaluat.stopRecord==='function'){d.EngineEvaluat.stopRecord();}return true;}
      // followV2: stop through the engine (same path the app itself uses) so egResultDone fires and
      // libList[index].ext gets the score; clearing egRecordState by hand would orphan the upload.
      var fv=find('followV2'); if(fv&&fv.egRecordState){if(fv.EngineEvaluat&&typeof fv.EngineEvaluat.stopRecord==='function'){fv.EngineEvaluat.stopRecord();return true;}if(typeof fv.stopRecord==='function'){fv.stopRecord();return true;}}
      var r=find('read'); if(r&&r.egRecordState){
        try{
          if(typeof r.stopRecord==='function') r.stopRecord();
          else if(typeof r.stop==='function') r.stop();
          if(r.EngineEvaluat && typeof r.EngineEvaluat.stopRecord==='function') r.EngineEvaluat.stopRecord();
        }catch(e){}
        // 最后一招：直接清掉录音态，避免长课文/卡死时一直 "recording=true" 反复 force-stop。
        if(r.egRecordState) r.egRecordState = false;
        return true;
      }
    }catch(e){}
    return false;
  })()`);
}

// paperDetail record step helper: ensure the record window is open (call egStartRecord if needed).
async function ensureRecordStarted() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var d=find('paperDetail'); if(!d) return false;
    if(!d.egRecordState && d.process && d.process.processTypeId===4 && typeof d.egStartRecord==='function'){
      d.egStartRecord(d.process, d.process.infoData.timeCount||10);
      return true;
    }
    return !!d.egRecordState;
  })()`);
}

// paperDetail record step: the reference audio for what to say. The record step (type 4) asks the student
// to READ a full passage (模仿朗读/故事复述: pronunciation-scored, om.key empty). The correct model audio is
// the FULl paragraph reading, which lives on a preceding 播放原文/播放题干 step (processTypeId 1/2) whose text
// matches the record step's refText. Picking the NEArest preceding audio instead grabs a short segment, so the
// app hears a fragment then silence -> mismatch / score 0. We score each preceding audio by how well its text
// matches the record step's refText (or, with no refText, by length), and return the best. Null if none.
async function detailsAudio() {
  const url = await evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    function clean(s){return String(s||'').replace(/<[^>]*>/g,' ').replace(/[\\s]+/g,' ').trim();}
    var d=find('paperDetail'); if(!d) return null;
    var menu=d.list[d.menuIndex], sl=menu.smallList[d.smallIndex];
    var cur=sl.processList[d.seq]||{};
    var rec=clean((cur.oralTypeModel&&cur.oralTypeModel.refText)||'');
    var best=null, bestScore=-1;
    for(var i=d.seq-1; i>=0; i--){
      var x=sl.processList[i]||{}; var u=(x.infoData&&x.infoData.audioURL)||''; if(!u) continue;
      var t=clean((x.infoData&&x.infoData.showTxt)||'');
      var score=0;
      if(rec){ // leading-char match with the passage the student must read (full paragraph wins)
        for(var k=0;k<Math.min(rec.length,t.length,80);k++){ if(rec[k]===t[k]) score++; else break; }
      } else { // no refText -> prefer the longest text (the full passage, not a short segment)
        score=100000+t.length;
      }
      if(score>bestScore){ bestScore=score; best=u; }
    }
    if(best) return best;
    return (cur.infoData&&cur.infoData.audioURL)||null;   // fall back to the record step's own audio
  })()`);
  if (!url) return null;
  const key = slug('details_' + url);
  return ensureAudio('details_' + key, url);
}

// 角色扮演 record steps (om.name 翻译 / 问答题) are scored by KEY-PHRASE matching (om.key), not by
// pronunciation. There is no model audio URL; the answer is the model text. The engine scores the SPOKEN
// answer against the key phrases, so we synthesize those phrases (short, fast) and replay them. Trigger
// only when the record step exposes key phrases (hasKey). Else return null (caller replays model audio).
async function detailsAnswerText() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var d=find('paperDetail'); if(!d) return null;
    var om=d.process&&d.process.oralTypeModel||{};
    if(om.key){   // 翻译/问答题: keyword-scored. The engine accepts ANY key variant, and scoring is by
      // keyword match, so we only need to SPEAK ONE canonical answer. Speaking ALL variants concatenated
      // turned a short WAV into a multi-minute one, so double playback blocked each record step for minutes
      // (the "作业四无法正常进行" hang). Return just the first (most canonical) variant.
      // NOTE: the key separates the alternative answers by real newlines and punctuation, and this body is a
      // template literal: write a DOUBLE backslash before the "n" (and before the slash) so the page receives
      // an escaped newline, not a literal newline. A SINGLE backslash would inject a raw line break into the
      // regex/comment and the page would throw "SyntaxError: Unexpected identifier" (the "无分数/反复做第一部分"
      // regression), so DO NOT single-escape. Split on the real newline/punctuation separators.
      var parts = om.key.split(/[\\n;\\/，,]+/).map(function(s){return s.trim();}).filter(Boolean);
      if(parts.length) return parts[0];
    }
    return null;
  })()`);
}

// Synthesize the given text into a WAV via the Windows System.Speech engine (PS) at a moderate rate and
// 16 kHz mono to keep the file small, cache it, and return the file path. Falls back to null on failure.
// 先 sanitizeForTts 去掉特殊字符(引号/$/反引号/emoji/HTML实体等)，再把文本写进 UTF-8 临时文件让 PS 读取朗读；
// 双保险避免含特殊字符的句子 TTS 失败 -> app 录到静音 -> 0 分。
async function synthAnswer(text) {
  if (!text) return null;
  const clean = sanitizeForTts(text);
  if (!clean) return null;
  const key = 'ano_' + slug(clean).slice(0, 40) + '_' + hashUrl(clean) + '.wav';
  const f = path.join(CACHE, key);
  if (fs.existsSync(f) && fs.statSync(f).size > 0) return f;
  const tfile = path.join(CACHE, 'tts_src_' + hashUrl(clean) + '.txt');
  try { fs.writeFileSync(tfile, clean, 'utf8'); } catch (e) { return null; }
  const fq = "'" + String(f).replace(/'/g, "''") + "'";
  const tq = "'" + String(tfile).replace(/'/g, "''") + "'";
  const ps = "Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Rate = 0; $s.SetOutputToWaveFile(" + fq + "); $s.Speak([System.IO.File]::ReadAllText(" + tq + ", [System.Text.Encoding]::UTF8)); $s.Dispose();";
  return new Promise((res) => {
    const timer = setTimeout(() => res(null), TTS_TIMEOUT_MS);   // bound the PowerShell TTS render
    execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], (err) => {
      clearTimeout(timer);
      try { fs.unlinkSync(tfile); } catch (e) {}
      if (!err && fs.existsSync(f) && fs.statSync(f).size > 0) res(f); else res(null);
    });
  });
}

// 读取当前朗读项的完整文本(单词/句子/课文/配音)，用于 TTS 合成回放。课文 originalText 含 HTML/phonetic 标记，
// 由 synthAnswer 内的 sanitizeForTts 清除后朗读。
async function currentFullText(snap) {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var w=find('readingLoudlyV2'); if(w){ var it=w.list[w.listIndex]||{}; return it.name||''; }
    var s=find('accentDetail'); if(s){ var p=s.process||{},i=p.infoData||{},om=p.oralTypeModel||{}; return om.refText||i.showTxt||''; }
    var r=find('read'); if(r){ var cp=r.currentParagraph||{}; return cp.originalText||''; }
    var db=find('DubbingIndex'); if(db){ var a=db._data||{},s2=(a.dubDetail&&a.dubDetail.sentences&&a.dubDetail.sentences[(a.sentenceIndex||0)]); return s2?(s2.originalText||''):''; }
    var fv=find('followV2'); if(fv){ var fit=(fv.libList||[])[fv.btnShowIndex||0]||{}; return fit.originalText||''; }
    return '';
  })()`);
}



// When paperDetail's save-upload flow stalls (loading stuck true after a record), force the step
// forward with nextFlow(). Returns true if it advanced. Safe no-op if component gone.
async function forceDetailsNext() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var d=find('paperDetail'); if(!d) return true;   // gone -> treat as advanced
    var before = d.menuIndex + ':' + d.smallIndex + ':' + d.seq;
    d.loading = false;                                // unstick the save-wait spinner
    if (typeof d.nextFlow === 'function') d.nextFlow();
    var after = d.menuIndex + ':' + d.smallIndex + ':' + d.seq;
    return (before !== after);
  })()`);
}

// ---- 课文听读(新)·逐句跟读 (followV2) helpers ----
// 每句独立录音窗：egStartRecord(curLibItem, index) 开录(评分核 en.sent.score, 窗口=1.5×句时长)，
// 引擎异步回分写入 libList[index].ext；全部句子都有 ext 后 submitDisable=false 才能提交。
// 进度存 localStorage(restoreProgress)，重进自动续做。
// Snapshot of followV2 state used to gate re-records and detect score round-trip completion.
async function followState() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var fv=find('followV2'); if(!fv) return {found:false};
    var fl=fv.libList||[], i=fv.btnShowIndex||0, it=fl[i]||{}, done=0;
    for(var k=0;k<fl.length;k++){ if(fl[k]&&fl[k].ext) done++; }
    return {found:true,index:i,total:fl.length,doneCount:done,recording:!!fv.egRecordState,
      curScored:!!it.ext,submitDisable:!!fv.submitDisable};
  })()`);
}
// Current sentence's full text (originalText keeps <b> tags etc.; synthAnswer strips them via sanitizeForTts).
async function followText() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var fv=find('followV2'); if(!fv) return '';
    var it=(fv.libList||[])[fv.btnShowIndex||0]||{};
    return it.originalText||'';
  })()`);
}
// Submit once EVERY sentence has a score (submit() re-checks submitDisable itself; safe to call).
async function submitFollow() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var fv=find('followV2'); if(!fv) return false;
    var fl=fv.libList||[];
    if(!fl.length) return false;
    for(var i=0;i<fl.length;i++){ if(!fl[i]||!fl[i].ext) return false; }   // still missing scores -> not submit-ready
    if(typeof fv.submit!=='function'||fv.submitDisable) return false;
    fv.submit();
    return true;
  })()`);
}
// originalTextV2 (课文听读菜单页): report the practice-type buttons (name+done state) so the loop can
// skip finished items, and provide click-进入 / goBack actions.
async function followPrepInfo() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var o=find('originalTextV2'); if(!o) return null;
    var tl=o.typeList||[];
    var items=[];
    for(var i=0;i<tl.length;i++){
      var t=tl[i]||{};
      items.push({name:t.practiceTypeName||('type'+t.practiceType), type:t.practiceType,
        done:!!(t.score!=null&&t.scoreRate!=null&&t.scoreRate>0)});
    }
    var hw=o.homeworkItem||{};
    return {homeWorkId:o.homeWorkId||hw.id||'', items:items};
  })()`);
}
async function followPrepStart() {
  return evaluate(`(function(){
    function leaf(t){return [...document.querySelectorAll('*')].filter(function(e){return e.children.length===0 && (e.innerText||'').trim()===t;});}
    var b=leaf('去完成');
    if(b.length){ b[0].click(); return true; }
    return false;
  })()`);
}
async function followPrepBack() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var o=find('originalTextV2'); if(!o) return false;
    if(typeof o.goBack==='function'){ o.goBack(); return true; }
    return false;
  })()`);
}

// Jump paperDetail to a specific sub-exercise menu (reFormIndex always starts at menu 0, so when we
// want a later menu we set menuIndex directly and reload). Returns true if the menu changed.
async function gotoDetailsMenu(idx) {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var d=find('paperDetail'); if(!d) return false;
    if (typeof idx !== 'number' || idx < 0 || idx >= d.list.length) return false;
    var before = d.menuIndex;
    d.menuIndex = idx;
    if (typeof d.getList === 'function') d.getList();
    else if (typeof d.readList === 'function') d.readList();
    return (d.menuIndex !== before) || true;
  })()`);
}

// 趣味配音 (DubbingIndex) 录音开始/停止：逐句录制，EngineEvaluat.stopRecord() 定稿+评分。
async function dubStart() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var d=find('DubbingIndex'); if(!d) return false;
    var st=d._data&&d._data.egRecordState;
    if(!st){
      var eng=d.EngineEvaluat;
      // 配音需与视频同步：先播视频，再依次尝试多种启动录音的方式。
      if(typeof d.videoStart==='function'){ try{ d.videoStart(); }catch(e){} }
      if(eng && typeof eng.startRecord==='function'){ try{ eng.startRecord(); }catch(e){} }
      else if(typeof d.recordAudio==='function'){ try{ d.recordAudio(); }catch(e){} }
      else if(typeof d.egStartRecord==='function'){ try{ d.egStartRecord(); }catch(e){} }
    }
    return !!(d._data&&d._data.egRecordState);
  })()`);
}
// 点击 app 原生的录音按钮(.record，i.e. 「点击录音」)——与配音一致，走 app 真正的录音状态机。
// 单词/课文之前用 egStartRecord() 直接调方法，不会触发 app 的录音流程，录出来的音评分低/0 分。
// 若找不到 .record，再回退调用组件自身的录音方法。
async function clickRecordBtn() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var r=document.querySelector('.record');
    if(r){ r.click(); return true; }   // app 原生录音按钮
    var w=find('readingLoudlyV2'); if(w&&typeof w.egStartRecord==='function'){ w.egStartRecord(); return true; }
    var s=find('accentDetail'); if(s&&typeof s.startRecord==='function'){ s.startRecord(); return true; }
    var rd=find('read'); if(rd&&typeof rd.egStartRecord==='function'){ rd.egStartRecord(); return true; }
    return false;
  })()`);
}
async function dubStop() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var d=find('DubbingIndex'); if(!d) return false;
    if(d.EngineEvaluat && typeof d.EngineEvaluat.stopRecord==='function'){ d.EngineEvaluat.stopRecord(); return true; }
    else if(typeof d.stopRecord==='function'){ d.stopRecord(); return true; }
    return false;
  })()`);
}
// 趣味配音: 模拟点击 app 的录音按钮(div.record)触发真实录音流程(egRecordState -> true)。
// 仅未录音时点击(避免把已开始的录音再点一次反而停止)。
async function dubClickRecord() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var d=find('DubbingIndex'); var a=(d&&d._data)||{};
    var r=document.querySelector('.record');
    if(!r) return false;
    if(!a.egRecordState){ r.click(); return true; }
    return true;   // 已在录音
  })()`);
}
async function dubRecording() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var d=find('DubbingIndex'); if(!d) return false; return !!(d._data&&d._data.egRecordState);
  })()`);
}
// 暂停视频：防止 app 在配音页自动播放/跳段，把当前句(尤第一句)跳过。
async function dubPauseVideo() {
  return evaluate(`(function(){
    var v=document.querySelector('video');
    if(v){ try{ v.pause(); }catch(e){} }
    return true;
  })()`);
}
// 跳到指定句(下标 i)：用 previousSentence/nextSentence 循环调整，并把视频定位到该段开头。
async function dubGoSentence(i) {
  const idx = Number(i) || 0;
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var d=find('DubbingIndex'); if(!d) return false;
    var a=d._data||{};
    var target=${JSON.stringify(idx)};
    var cur=(a.sentenceIndex||0), guard=0;
    while(cur>target && guard<12 && typeof d.previousSentence==='function'){ try{ d.previousSentence(); }catch(e){} cur=(a.sentenceIndex||0); guard++; }
    while(cur<target && guard<12 && typeof d.nextSentence==='function'){ try{ d.nextSentence(); }catch(e){} cur=(a.sentenceIndex||0); guard++; }
    var v=document.querySelector('video');
    var s=(a.dubDetail&&a.dubDetail.sentences&&a.dubDetail.sentences[target]);
    if(v && s && s.sectionBeginTime!=null){ try{ v.currentTime=s.sectionBeginTime; }catch(e){} }
    return (a.sentenceIndex===target);
  })()`);
}
// 取当前句的真实文本(从 dubDetail.sentences[sentenceIndex].originalText)。
async function dubCurrentText() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var d=find('DubbingIndex'); if(!d) return '';
    var a=d._data||{}; var s=(a.dubDetail&&a.dubDetail.sentences&&a.dubDetail.sentences[(a.sentenceIndex||0)]);
    return s ? (s.originalText||'') : '';
  })()`);
}
// 点「提交」完成整个配音。按钮文案可能因不同作业而异(提交/完成/完成配音/提交作业等)，逐一命中；
// 命中"最具体"(文本最短)的那个元素并点击。返回 true 表示点到了某个提交按钮。
async function dubSubmit() {
  return evaluate(`(function(){
    var texts=['提交','提交作业','提交配音','完成','完成作业','完成配音'];
    for(var i=0;i<texts.length;i++){
      var t=texts[i];
      var els=[...document.querySelectorAll('*')].filter(function(e){ return (e.innerText||'').trim()===t; });
      if(els.length){ els.sort(function(a,b){return (a.innerText||'').length-(b.innerText||'').length;})[0].click(); return true; }
    }
    return false;
  })()`);
}
// 趣味配音：录完当前句后推进。若推进后句序不再变化(已到最后一个"可录"句)，等待引擎评分/上传完成后点「提交」。
// app 的 nextSentence() 在最后一个可录句后不再前进，因此以"句序是否变化"判定末尾，比 index>=total-1 更稳。
// 返回 true 表示触发了提交。已推进或已提交过则直接返回。
async function dubAdvanceOrSubmit(snapIndex, advResult) {
  if (dubDone) return false;
  if (advResult !== 'dub-stuck') return false;   // 已前进到下一句，交给主循环继续
  let moved = false, leftPage = false;
  for (let w = 0; w < 8; w++) {
    await wait(1000);
    const a2 = await advance();                   // 再试推进(等引擎异步评分/上传完成，避免误判为末尾)
    if (a2 === 'dub-advanced') { moved = true; break; }
    const s2 = await detect();
    if (!s2.found || s2.type !== 'dub') { leftPage = true; break; }   // app 已离开配音页(可能已提交/跳转)
    if ((s2.index) !== snapIndex) { moved = true; break; }
  }
  if (moved || leftPage) return false;
  // 仍停在当前句(已是最后一个可录句)且未离开配音页 -> 触发提交完成整个配音。
  dubDone = true;
  let sub = false;
  for (let t = 0; t < 8; t++) { sub = await dubSubmit(); if (sub) break; await wait(1000); }
  console.log('   [dub] ' + (sub ? 'last sentence done; triggered submit.' : 'submit button not found (retried).'));
  return sub;
}
// 把视频定位到当前句段起点并暂停(让 app 停在当前句，防止自动跳段跳过)。
async function dubRewindCurrent() {
  return evaluate(`(function(){
    function find(n){var c=null;document.querySelectorAll('*').forEach(function(el){if(!c&&el.__vue__&&el.__vue__.$options.name===n)c=el.__vue__;});return c;}
    var d=find('DubbingIndex'); if(!d) return false;
    var a=d._data||{}; var idx=a.sentenceIndex||0;
    var s=(a.dubDetail&&a.dubDetail.sentences&&a.dubDetail.sentences[idx]);
    var v=document.querySelector('video');
    if(v){ try{ v.pause(); if(s&&s.sectionBeginTime!=null){ v.currentTime=s.sectionBeginTime; } }catch(e){} }
    return true;
  })()`);
}
// 趣味配音准备页: 点「开始配音」进入 DubbingIndex.
async function dubPrepStart() {
  return evaluate(`(function(){
    function leaf(t){return [...document.querySelectorAll('*')].filter(function(e){return e.children.length===0 && (e.innerText||'').trim()===t;});}
    var b=leaf('开始配音'); if(b.length){ b[0].click(); return true; }
    return false;
  })()`);
}

async function processItem() {
  const snap = await detect();
  if (!snap.found) return { ok: false, reason: 'no item' };
  console.log(`[${snap.type}] (${snap.index}${snap.total ? '/' + snap.total : ''}) "${(snap.text || '').slice(0, 40)}"`);

  // Word-choice (选词/看义选词): no mic/audio needed, just click the correct option.
  if (snap.type === 'choice') {
    if (snap.answerIndex < 0) { console.log('   !! no correct answer option found'); return { ok: false, reason: 'no answer' }; }
    const picked = await chooseAnswer();
    console.log('   picked correct option: ' + (picked ? picked.text : '?'));
    await wait(800);
    return { ok: true };
  }

  // 趣味配音准备页 (FunDubbing): click 开始配音 to enter the DubbingIndex dubbing screen.
  if (snap.type === 'dub-prep') {
    // 这是一个全新的配音：重置上次配音留下的"已完成/已回退"状态，修复"第二次趣味配音无法正常录音"。
    dubDone = false; dubBackDone = false; dubKey = '';
    const clicked = await dubPrepStart();
    console.log('   [dub-prep] ' + (clicked ? 'clicked 开始配音 -> entering dubbing.' : '开始配音 button not found.'));
    // 尽快暂停视频并回到第0句，避免 app 自动播放/跳到后面句，造成"先跳到第二句再返回第一句"。
    await wait(600);
    await dubPauseVideo();
    const back = await dubGoSentence(0);
    if (back) { console.log('   [dub-prep] parked at sentence 0.'); }
    await wait(1200);
    return { ok: true };
  }

  // 作业二 趣味配音 (DubbingIndex): 逐句配音。**模拟点击 app 的录音按钮(div.record)** 触发真实录音，
  // 再把当前句 TTS 合成回放给麦克风，app 采集到正确发音并评分。进入即暂停视频(防自动跳段跳过第一句)；
  // 若 app 已自动跳到后面句，仅首次回退到第0句补录。
  if (snap.type === 'dub') {
    // 若切换到另一个配音(不同背景音频/句数)，重置上次配音的状态，保证第二次配音能正常录音。
    const dk = (snap.audioUrl || '') + '|' + snap.total;
    if (dubKey !== dk) { dubKey = dk; dubDone = false; dubBackDone = false; }
    if (dubDone) { console.log('   [dub] already done; waiting for submit.'); await wait(1200); return { ok: true }; }
    await dubPauseVideo();
    if (snap.index > 0 && !dubBackDone) { const back = await dubGoSentence(0); if (back) { console.log('   [dub] back to sentence 0.'); } dubBackDone = true; await wait(600); }
    else { dubBackDone = true; }
    await dubRewindCurrent();   // 视频定位到当前句段起点并暂停
    // 预合成当前句 TTS，避免"点录音后再合成"导致录音开头 0.5~1 秒没录上(第一句前半段缺失)。
    const line = (await dubCurrentText()) || snap.text;
    const cleaned = sanitizeForTts(line);
    console.log('   [dub] #' + snap.index + ' 句长=' + (line ? line.length : 0) + ' 文本="' + (line || '').slice(0, 60) + '"');
    if (line && line !== cleaned) console.log('   [dub]   清洗后="' + cleaned.slice(0, 60) + '"');
    const awav = line ? await synthAnswer(line) : null;
    // 点一次录音按钮并立即回放 TTS。不要在点击后加轮询/预热——那会把 TTS 播放拖到 app 的录音窗之外，
    // 出现"开始录音了但还没录就跳到下一题"。只放一遍：连放两遍会让同一句被录到两次("不清晰")或超窗截断("只录到部分")。
    const started = await dubClickRecord();
    console.log('   [dub] ' + (started ? 'clicked record button.' : 'record button not found.'));
    if (awav) { await playAudio(awav); console.log('   [dub] replayed TTS (' + fs.statSync(awav).size + 'B).'); }
    else if (line) { console.log('   [dub] !! 本句 TTS 生成失败(文本含引号/特殊字符或语音引擎报错) -> 会 0 分.'); }
    else { console.log('   [dub] !! 本句文本为空 -> 跳过 TTS -> 会 0 分.'); }
    // 等 app 自然完成该段录音/评分(有界)，不主动强制停录(避免 app 提前定稿跳题)。
    const endD = Date.now() + 8000;
    while ((await dubRecording()) && Date.now() < endD) { await wait(600); }
    console.log('   [dub] segment done (recording=' + (await dubRecording()) + ').');
    // 提交在主循环的 dub 后步处理：录完最后一句后句序不再前进时触发，避免依赖脆弱的 index>=total-1。
    return { ok: true };
  }

  // 课文听读(新)菜单页 (originalTextV2): auto-click 「去完成」 to enter the followV2 practice screen.
  // If every practice type on this homework already has a score (scoreRate>0), return not-ok so the
  // main loop treats this item as complete instead of looping on the menu forever.
  if (snap.type === 'follow-prep') {
    const info = await followPrepInfo();
    const items = (info && info.items) || [];
    const allDone = items.length > 0 && items.every(it => it.done);
    if (allDone) {
      console.log('   [follow-prep] 全部练习类型已有成绩 -> 该项完成，返回上一级。');
      await followPrepBack();
      await wait(1500);
      return { ok: false, reason: 'follow-prep all-done' };
    }
    const clicked = await followPrepStart();
    console.log('   [follow-prep] ' + (clicked ? 'clicked 去完成 -> entering 逐句跟读.' : '去完成 button not found.'));
    await wait(1500);
    return { ok: true };
  }

  // 课文听读(新)·逐句跟读 (followV2): 每句独立录音窗(1.5×句时长)，结果异步写入 libList[i].ext。
  // 做法与单词/句子朗读一致：预合成当前句 TTS → 开录立即回放 → 回放完停录 → 等引擎回分(ext 写入)
  // → 推进下一句；全部句子都有分数后自动 submit()。进度存 localStorage，重进自动续做。
  if (snap.type === 'follow') {
    const st0 = await followState();
    if (!st0.found) return { ok: false, reason: 'followV2 gone' };
    // 全部句子已有分数 -> 直接提交(重进恢复场景；submit() 内部还会校验 submitDisable)。
    if (st0.doneCount >= st0.total && st0.total > 0) {
      const sub = await submitFollow();
      console.log('   [follow] all ' + st0.total + ' sentences scored; submit -> ' + (sub ? 'triggered.' : 'failed.'));
      followCurId = '';
      await wait(2500);
      return { ok: true };
    }
    // 当前句已评分但句序未推进(app 在等操作)：nextFlow 推进；若已到最后一句则等提交。
    if (st0.curScored && st0.index === (st0.total - 1)) {
      console.log('   [follow] last sentence scored; waiting for submit readiness.');
      await wait(1500);
      return { ok: true };
    }
    if (st0.curScored) { await advance(); await wait(800); return { ok: true }; }
    // 预合成当前句 TTS(含 <b> 等标签，由 sanitizeForTts 清洗)。
    const line = (await followText()) || snap.text;
    const cleaned = sanitizeForTts(line);
    console.log('   [follow] #' + (snap.index + 1) + '/' + snap.total + ' (已完成 ' + (st0.doneCount || 0) + ') 句长=' + (line ? line.length : 0) + ' 文本="' + (line || '').slice(0, 60) + '"');
    if (line && line !== cleaned) console.log('   [follow]   清洗后="' + cleaned.slice(0, 60) + '"');
    const awav = line ? await synthAnswer(line) : null;
    if (!awav) { console.log('   !! [follow] 本句 TTS 生成失败(文本含特殊字符或语音引擎报错).'); return { ok: false, reason: 'follow tts failed' }; }
    // 开录并立即回放 TTS。只放一遍：评分按整句发音比对，连放两遍会被截断/判不清晰。
    await startRecord();
    await wait(150);
    await playAudio(awav);
    console.log('   [follow] replayed TTS (' + fs.statSync(awav).size + 'B).');
    // 回放完稍等尾音到达麦克风后停录 -> 引擎上传回分(异步)。等到 egRecordState 清除+ext 写入或窗口超时。
    await wait(400);
    await stopRecord();
    const deadline = Date.now() + 20000;
    let scored = false;
    while (Date.now() < deadline) {
      await wait(1000);
      const st = await followState();
      if (!st.found) { scored = true; break; }                     // submitted & navigated away
      if (!st.recording && st.doneCount > (st0.doneCount || 0)) { scored = true; break; }
      if (!st.recording && (st.index !== st0.index || st.total !== st0.total)) { scored = true; break; }
    }
    console.log('   [follow] sentence ' + (scored ? 'scored.' : 'score pending (will retry).'));
    return { ok: true };
  }

  // Homework-4 (paperDetail) multi-step flow. Only the record step (processTypeId 4) captures audio;
  // other steps (0/1/2/3/5/9 = 录音提示/播放/等待/视频) just need to be advanced through via goNext().
  if (snap.type === 'details') {
    if (snap.sub !== 4) {
      console.log('   [details] step type ' + snap.sub + ' (play/wait/prompt) — skipping record.');
      return { ok: true, skipRecord: true };
    }
    // Record step: the app's readList() already calls egStartRecord() when the step loads, so we may
    // already be recording. Ensure the record window is open, replay the correct audio into the mic,
    // then force-stop so the engine scores it and msgHandle clears saveRecordAnswer.
    const p = await ensureRecordStarted();
    if (!p) return { ok: false, reason: 'record not started' };
    await wait(700);
    // 角色扮演(问答题): scored by key-phrase matching — synthesize the model answer & replay it.
    // 模仿朗读/故事复述: scored by pronunciation — replay the reference/model audio.
    const ansTxt = await detailsAnswerText();
    let replayed = false;
    if (ansTxt) {
      const awav = await synthAnswer(ansTxt);
      if (awav) { await playAudio(awav); await playAudio(awav); console.log('   [details] replayed synthesized answer (问答题).'); replayed = true; }
    }
    if (!replayed) {
      const daudio = await detailsAudio();
      if (daudio) {
        // 模仿朗读/故事复述 are pronunciation-scored: the student reads the passage ONCE. Replay the model
        // audio a single time (it IS the passage reading). Do NOT loop it — looping plays the passage twice,
        // and the app's recording typically ends (or stops at the first pass) leaving the repeat unrecorded /
        // unclear ("后半段没录上/不清楚" -> 低分). After the single play the window may hold trailing silence;
        // that is the normal "student finished" tail and the engine scores the one complete reading.
        await playAudio(daudio);
        console.log('   [details] replayed model audio (1x, ' + (fs.statSync(daudio).size) + 'B file, window=' + (snap.windowSec || '?') + 's).');
      }
    }
    await wait(600);
    await stopRecord();
    const end = Date.now() + 2500;
    while ((await recording()) && Date.now() < end) { await wait(1000); }
    console.log('   [details] record ended (recording=' + (await recording()) + ')');
    return { ok: true, record: true };
  }

  // 单词/句子：用 TTS 合成回放(与配音一致)——回放参考音频会被引擎判 0(实测 physiology: 参考=0分, TTS=97.5分)。
  // 课文：保持原样，仍回放参考音频(用户要求只改单词/句子的 TTS，其它不变)。
  let audio;
  if (snap.type === 'word' || snap.type === 'sentence') {
    const ttxt = (await currentFullText(snap)) || snap.text;
    audio = await synthAnswer(ttxt);
    if (!audio) { console.log('   !! TTS 生成失败(文本="' + ttxt.slice(0, 40) + '")'); return { ok: false, reason: 'no audio' }; }
    console.log('   [' + snap.type + '] TTS(' + snap.index + '): "' + ttxt.slice(0, 40) + '" -> ' + fs.statSync(audio).size + 'B');
  } else {
    // 课文等：回放参考音频(原逻辑)
    const audioKey = slug(snap.text).slice(0, 40) + '_' + hashUrl(snap.audioUrl);
    audio = await ensureAudio(snap.type + '_' + audioKey, snap.audioUrl);
    if (!audio) { console.log('   !! no audio (url="' + snap.audioUrl + '")'); return { ok: false, reason: 'no audio' }; }
    console.log('   [' + snap.type + '] audio(' + snap.index + '): "' + snap.audioUrl + '" -> ' + fs.statSync(audio).size + 'B');
  }

  const winSec = (snap.windowSec || 10);
  const first = snap.type !== 'choice' && !didFirstRecord;   // capture BEFORE flipping the flag
  // "每个朗读的最开始(1/xx)多停1秒": the first item of a read-aloud series. Sentence reports index
  // as seq+1 (1-based), others are 0-based. So the series start is index===1 (sentence) or index===0.
  const atStart = (snap.type === 'sentence') ? (snap.index === 1) : (snap.index === 0);
  if (atStart) await wait(1000);                        // +1s at the very start to avoid a missed recording
  if (snap.type !== 'text') await wait(500);                 // 0.5s lead-in before word/sentence record
  // 关键：用 egStartRecord() 触发 app 的录音。注意：单词的 .record 元素点击并不会真正开始录音
  // (只有配音那种 .record 才有效)，所以仍走组件方法开始录音，随后立即回放正确发音。
  await startRecord();
  await wait(snap.type === 'text' ? 200 : 150);   // 极小前置，等录音真正开始后再回放
  didFirstRecord = true;
  if (snap.type === 'text') {
    // Article: play the full audio once (it IS the whole paragraph reading). Do NOT loop it.
    await playAudio(audio);
    console.log('   [text] replayed model audio (1x, ' + (fs.statSync(audio).size) + 'B file, window=' + winSec + 's).');
  } else {
    // Word/sentence: play the correct pronunciation immediately (no long lead-in), let the app record it.
    await playAudio(audio);
  }
  // 播完后短暂停一下让语音到达麦克风，然后停录，并等录音态清空，让主循环的 advance()(nextList/goNext)
  // 能切到下一条(恢复"读完自动下一条")。之前改成纯等待自然停录会等太久/卡住，看起来"不自动下一条"。
  if (snap.type !== 'text') await wait(300);   // 单词/句子留少量尾巴
  await stopRecord();                           // 强制停(sentence/text 有效；word 无 stopRecord 则无效果)
  const end = Date.now() + 4000;
  while ((await recording()) && Date.now() < end) { await wait(800); }
  // word 没有 stopRecord 方法时靠 app 自己停(有界)
  const end2 = Date.now() + 8000;
  while ((await recording()) && Date.now() < end2) { await wait(800); }
  console.log('   record window ended (recording=' + (await recording()) + ')');
  return { ok: true };
}

// 自动删除多余录音：清理 audio-cache 里过期的文件，避免旧/无用录音越积越多。
// - TTS 合成 WAV (ano_*.wav) 会随每次答案文本重新生成，删除旧的最安全（默认 >1 天即删）。
// - 其它缓存音频(模型/单词/课文 mp3) 以 URL+文本哈希命名，删除后会按需重新下载（默认 >7 天）。
// 通过 config.json 的 cacheTtsMaxAgeDays / cacheAudioMaxAgeDays 调整，设为 0 表示该项不清理。
function cleanupCache() {
  try {
    if (!fs.existsSync(CACHE)) return 0;
    const ttsMaxAge  = Math.max(0, (CFG.cacheTtsMaxAgeDays   || 1) * 86400000);
    const audioMaxAge= Math.max(0, (CFG.cacheAudioMaxAgeDays || 7) * 86400000);
    const now = Date.now();
    let deleted = 0;
    for (const name of fs.readdirSync(CACHE)) {
      const fp = path.join(CACHE, name);
      try {
        const st = fs.statSync(fp);
        if (!st.isFile()) continue;
        const isTts = /^ano_/i.test(name);
        const maxAge = isTts ? ttsMaxAge : audioMaxAge;
        if (maxAge > 0 && (now - st.mtimeMs) > maxAge) {
          fs.unlinkSync(fp);
          deleted++;
        }
      } catch (e) {}
    }
    if (deleted) console.log('   [cache] cleaned ' + deleted + ' stale recording file(s) from ' + CACHE);
    return deleted;
  } catch (e) { return 0; }
}

async function main() {
  await client();
  await ensureCableMic();
  cleanupCache();                       // 自动删除多余/过期录音
  const cmd = process.argv[2] || 'run';
  if (cmd === 'status') { console.log(JSON.stringify(await detect(), null, 2)); return; }
  if (cmd === 'run' || cmd === 'runall') {
    const n = cmd === 'runall' ? Infinity : (Number(process.argv[3]) || 1);
    console.log('target=' + (n === Infinity ? 'ALL' : n));
    let done = 0, worstSame = 0, lastKey = null, supKind = null, supUntil = 0;
    while (done < n) {
      try {
      const snap = await detect();
      if (!snap.found) { console.log('reading screen not detected; is the exercise open? (use watch to auto-wait)'); break; }
      if (snap.type === 'enter') {
        const now = Date.now();
        if (snap.enter === supKind && now < supUntil) { await wait(1500); continue; }
        // 作业四三个子题全部完成 -> 不再重开 (避免循环)。
        if ((snap.enter === 'paperScore' || snap.enter === 'bagList') && detailMenuIdx >= DETAIL_MENU_NAMES.length) {
          console.log('   [run] 作业四 的子练习已全部完成; 停止重开。'); break;
        }
        console.log('[enter] auto-opening: ' + snap.enter);
        const tgt = DETAIL_MENU_NAMES[detailMenuIdx] || DETAIL_MENU_NAMES[0];
        const r = snap.enter === 'paperScore' ? ((await enterPaperScore(tgt)) ? 'paperScore->redo' : 'paperScore->none') : await enterFromList(snap.enter);
        if (r && /done-or-none|fallback/.test(r)) { supKind = snap.enter; supUntil = Date.now() + 30000; console.log('   "' + snap.enter + '" 无未完成可自动做; 30s内不再重开。'); }
        else if (r && /->go|->redo|->detail|->read|->choice/.test(r)) { supKind = null; supUntil = 0; }
        await wait(1200); continue;
      }
      // Let paperDetail record steps (sub===4) through even though they auto-start recording:
      // processItem() forces them (replay + stop). Other recording states just wait.
      if (snap.recording && !(snap.type === 'details' && snap.sub === 4) && !(snap.type === 'follow' && snap.doneCount < snap.total)) { console.log('currently recording; waiting...'); await wait(1500); continue; }
      // follow(followV2) uses doneCount as its progress key: if the score count didn't move for 3
      // rounds while NOT recording, the sentence likely needs the app's own score round-trip —
      // wait longer instead of re-recording over it (which would overwrite the pending score).
      const key = snap.type + ':' + (snap.type === 'follow' ? snap.doneCount : snap.index);
      if (lastKey === key) { worstSame++; } else { worstSame = 0; lastKey = key; }
      if (worstSame >= 3) { console.log('no progress for 3 rounds (idx=' + snap.index + '); stopping to avoid a loop.'); break; }
      const r = await processItem();
      done++;
      if (snap.type === 'word' || snap.type === 'text') readDone = true;   // reading part done -> next time on unitWordListV2 open choice
      if (!r.ok) { console.log('   !! ' + r.reason); break; }
      // Advance to the next item (for text this also submits the last paragraph).
      // If the component is already gone (submitted/navigated), advance() is a safe no-op.
      // 趣味配音准备页: processItem 已在第0句停好，这里不要再 advance()——否则 nextSentence() 会把 app
      // 推到第1句(造成"先跳到第二句再返回第一句")。其它题型正常推进。
      const adv = snap.type === 'dub-prep' || snap.type === 'follow-prep' ? null : await advance();
      // 趣味配音：录完一句后推进；若句序不再前进(已到最后一句)则触发提交，保证能自动提交并返回作业详情。
      if (snap.type === 'dub') {
        await dubAdvanceOrSubmit(snap.index, adv);
      }
      // followV2: 录完一句后推进下一句(由 processItem 内的 st0.curScored 分支或本循环 nextFlow 完成)，
      // 全部句子有分数后 submit()。提交后 app 弹回 originalTextV2 菜单页，主循环的下轮 follow-prep
      // 分支检测 allDone 自动返回上一级，不会重做。
      // accentDetail: goNext may be a no-op while the engine's async callback hasn't cleared
      // egRecordState/spinning yet. Wait and retry until the sentence index actually moves.
      if (snap.type === 'sentence' && adv === 'sentence-pending') {
        for (let w = 0; w < 12; w++) {
          await wait(1000);
          const s2 = await detect();
          if (!s2.found || s2.recording) continue;               // still busy
          if ((s2.index) !== snap.index) break;                  // advanced
          // reached the last recorded index and can't advance further -> submit the exercise
          if (w >= 5) {
            const sub = await submitSentence();
            if (sub) console.log('   last sentence recorded; triggered submit.');
            break;
          }
          const a2 = await advance();
          if (a2 === 'sentence-advanced') break;
        }
      }
      // paperDetail record step (sub 4): the app's save-upload flow advances on its own once the score
      // is uploaded. If 'loading' stayed stuck (a race from rapid goNext), unstick it and nudge nextFlow.
      if (snap.type === 'details' && snap.sub === 4) {
        for (let w = 0; w < 10; w++) {
          await wait(1000);
          const s2 = await detect();
          if (!s2.found) break;
          if ((s2.menu !== snap.menu) || (s2.index !== snap.index)) break;   // advanced (or moved menu)
          // stuck: force the step forward (recording already saved)
          const st = await forceDetailsNext();
          if (st) { console.log('   [details] record step stuck; forced nextFlow.'); break; }
        }
      }
      // Once a record step of menu N is done, remember to start the NEXT re-entry at menu N+1, and if
      // we landed back on menu 0 (reFormIndex always starts at 0) jump straight to the requested menu.
      if (snap.type === 'details' && snap.sub === 4 && (typeof snap.menu === 'number')) {
        detailMenuIdx = Math.max(detailMenuIdx, snap.menu + 1);
      }
      if (snap.type === 'details' && detailMenuIdx > 0 && snap.menu === 0) {
        const g = await gotoDetailsMenu(detailMenuIdx);
        if (g) console.log('   [run] jumped to details menu ' + detailMenuIdx + ' (' + (DETAIL_MENU_NAMES[detailMenuIdx] || '') + ')');
      }
      await wait(700);
      if (done >= n) break;
      } catch (e) {
        console.log('   [run] error: ' + (e && e.message ? e.message : e));
        if (/ECONNREFUSED|closed|WebSocket|evaluate timeout/i.test(e && e.message ? e.message : String(e))) {
          console.log('   [run] connection/eval hiccup; reconnecting...');
          try { cdp = null; await client(); } catch (e2) { console.log('   [run] reconnect failed: ' + (e2 && e2.message)); }
        }
        await wait(1500);
      }
    }
    console.log('RUN ENDED (' + done + ' processed).');
    return;
  }
  if (cmd === 'watch') {
    console.log('watch mode: auto-reads any read-aloud exercise that opens. Waiting...');
    let idle = 0, errCount = 0, stuckRec = 0, suppressKind = null, suppressUntil = 0, cooldownUntil = 0;
    for (;;) {
      try {
        const snap = await detect();
        if (snap.found) {
          idle = 0; errCount = 0;
          if (snap.type === 'enter') {
            // 打开作业后，自动识别可自动完成且未完成的子作业/题目并完成；跳过已完成的；完成整份后不再重开。
            const now = Date.now();
            if (suppressKind === snap.enter && now < suppressUntil) { await wait(1500); continue; }
            if (now < cooldownUntil) { await wait(1500); continue; }
            // 作业四三个子题全部完成 -> 不再重开 (避免循环)。
            if ((snap.enter === 'paperScore' || snap.enter === 'bagList') && detailMenuIdx >= DETAIL_MENU_NAMES.length) {
              suppressKind = snap.enter; suppressUntil = now + 3600000;
              console.log('   [watch] 作业四 的子练习已全部完成; 不再自动重做 (suppress 1h).');
              await wait(1500); continue;
            }
            console.log('[enter] auto-opening: ' + snap.enter);
            let res;
            if (snap.enter === 'paperScore') {
              const tgt = DETAIL_MENU_NAMES[detailMenuIdx] || DETAIL_MENU_NAMES[0];
              res = (await enterPaperScore(tgt)) ? 'paperScore->redo' : 'paperScore->none';
            } else {
              res = await enterFromList(snap.enter);
            }
            if (res && /done-or-none|fallback/.test(res)) {
              suppressKind = snap.enter; suppressUntil = Date.now() + 30000;
              console.log('   [watch] "' + snap.enter + '" 无未完成可自动做; 30s内不再重开。');
            } else if (res && /->go|->redo|->detail|->read|->choice/.test(res)) {
              suppressKind = null; suppressUntil = 0;
            }
            await wait(1200); continue;
          }
          if (snap.recording && !(snap.type === 'details' && snap.sub === 4) && !(snap.type === 'follow' && snap.doneCount < snap.total)) {
            stuckRec++;
            if (stuckRec >= 30) {   // ~45s of "recording" with no progress -> force-stop once
              console.log('   [watch] recording stuck; force-stopping...');
              await stopRecord();
              stuckRec = 0;
            }
            await wait(1500);
            continue;
          }
          stuckRec = 0;
          if (snap.type === 'word' || snap.type === 'text') readDone = true;   // reading done -> next time on unitWordListV2 open choice
          await processItem();
          // 趣味配音准备页: processItem 已在第0句停好，这里不要再 advance()——否则 nextSentence() 会把 app
          // 推到第1句(造成"先跳到第二句再返回第一句")。其它题型正常推进。逐句跟读菜单页同理。
          const adv = (snap.type === 'dub-prep' || snap.type === 'follow-prep') ? null : await advance();
          // 趣味配音：录完一句后推进；若句序不再前进(已到最后一句)则触发提交，保证能自动提交并返回作业详情。
          if (snap.type === 'dub') {
            await dubAdvanceOrSubmit(snap.index, adv);
          }
          // accentDetail: goNext may no-op until the engine's async callback clears egRecordState/spinning.
          if (snap.type === 'sentence' && adv === 'sentence-pending') {
            for (let w = 0; w < 12; w++) {
              await wait(1000);
              const s2 = await detect();
              if (!s2.found || s2.recording) continue;
              if (s2.index !== snap.index) break;                 // advanced
              if (w >= 5) {                                       // last recorded index -> submit exercise
                const sub = await submitSentence();
                if (sub) console.log('   [watch] last sentence recorded; triggered submit.');
                break;
              }
              const a2 = await advance();
              if (a2 === 'sentence-advanced') break;
            }
          }
          // paperDetail record step (sub 4): the app's save-upload flow advances on its own once the
          // score is uploaded. If 'loading' stayed stuck, unstick it and nudge nextFlow (mirrors run loop).
          if (snap.type === 'details' && snap.sub === 4) {
            for (let w = 0; w < 10; w++) {
              await wait(1000);
              const s2 = await detect();
              if (!s2.found) break;
              if ((s2.menu !== snap.menu) || (s2.index !== snap.index)) break;   // advanced (or moved menu)
              const st = await forceDetailsNext();
              if (st) { console.log('   [watch] record step stuck; forced nextFlow.'); break; }
            }
          }
          // Once a paperDetail menu's record fully finished, advance the target menu so the next
          // re-entry (bagList->再做一次->重做) starts at the next sub-exercise instead of menu 0.
          if (snap.type === 'details' && snap.sub === 4 && (typeof snap.menu === 'number')) {
            detailMenuIdx = Math.max(detailMenuIdx, snap.menu + 1);
          }
          // If we just re-entered paperDetail but want a later menu (reFormIndex always starts at 0),
          // jump to the target menu directly.
          if (snap.type === 'details' && detailMenuIdx > 0 && snap.menu === 0) {
            const g = await gotoDetailsMenu(detailMenuIdx);
            if (g) console.log('   [watch] jumped to details menu ' + detailMenuIdx + ' (' + (DETAIL_MENU_NAMES[detailMenuIdx]||'') + ')');
          }
          // After completing a runnable exercise it often returns to a list screen. Cooldown all
          // auto-entering so it doesn't instantly re-open the just-finished exercise (review loop).
          cooldownUntil = Date.now() + 12000;
          await wait(700);
        } else {
          idle++; stuckRec = 0;
          if (idle === 1) console.log('waiting for a reading exercise...');
          await wait(1500);
        }
      } catch (e) {
        // Transient errors (CDP flash, WebSocket race, etc.) must NOT kill watch — log and retry.
        errCount++;
        console.log('   [watch] transient error (' + errCount + '): ' + (e && e.message ? e.message : e));
        if (/ECONNREFUSED|no app target|disconnect|closed|WebSocket/i.test(e && e.message ? e.message : String(e))) {
          console.log('   [watch] connection lost; reconnecting...');
          try { cdp = null; await client(); await ensureCableMic(); } catch (e2) { console.log('   [watch] reconnect failed: ' + (e2 && e2.message)); }
        }
        await wait(1500);
      }
    }
  }
  console.error('unknown command: ' + cmd);
}
main().then(() => process.exit(0)).catch(e => { console.error('FATAL:', e.stack || e.message); process.exit(1); });
