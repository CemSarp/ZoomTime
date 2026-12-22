const { app, BrowserWindow, ipcMain, protocol, session } = require('electron');
const { randomBytes } = require('node:crypto');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync, readFileSync } = require('node:fs');
const root = process.cwd();
const startedAt=Date.now();
const windows = new Map(), clients = new Map(), reports = new Map(), ready = new Set(), timers = new Set();
const identityReports=new Map(),dropRequests=new Set(),pendingCaptures=new Set();let snapshot=new Map();
const authorized=new Set(),permissionResults=new Map(),qualityResults=new Map(),checkResults=new Map(),checkRaceResults=new Map(),echoResults=new Map(),echoChanges=new Map(),screenShareResults=new Map();
const entry='zoomtime://app/main_window/index.html';
protocol.registerSchemesAsPrivileged([{scheme:'zoomtime',privileges:{standard:true,secure:true,supportFetchAPI:true}}]);
let server;
const roles=['host','guest','guest3','guest4','guest5'];
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const group={v:2,role:'host',endpoint:'wss://test.tail.ts.net:8443/zoomtime',groupId:id(90),hostId:id(1),members:roles.map((name,i)=>({id:id(i+1),name,token:randomBytes(32).toString('base64url')}))};
const member=role=>group.members[roles.indexOf(role)];
const traffic=Object.fromEntries(roles.map(role=>[role,{ice:0,description:0}]));
const phase=()=>{const c=server?.coordinator.snapshot;if(!c)return undefined;if(!c.pairs.length)return 'ringing';return c.pairs.every(p=>p.phase==='connected')?'connected':c.pairs.some(p=>p.phase==='reconnecting')?'reconnecting':'connecting';};
const generation=()=>Math.max(1,...(server?.coordinator.snapshot?.pairs.map(p=>p.generation)??[]));
const mediaOf=role=>server?.coordinator.snapshot?.members.find(m=>m.id===member(role).id)?.media;

const wait = async (predicate, label, timeout = 32000) => {
  const end = Date.now() + timeout;
  while (!predicate()) { assert.ok(Date.now() < end, label); await new Promise(r => setTimeout(r, 50)); }
};
app.whenReady().then(async () => {
  const { CALL_PROTOCOL_VERSION } = await import(join(root, 'src/protocol.ts'));
  const { startSignaling } = await import(join(root, 'src/signaling.ts'));
  const { SignalingClient } = await import(join(root, 'src/signaling-client.ts'));
  const { allowCallMedia, CONTENT_SECURITY_POLICY, CALL_PERMISSIONS_POLICY } = await import(join(root,'src/security.ts'));
  const roleOf=event=>[...windows].find(([,w])=>w.webContents===event.sender&&event.senderFrame===w.webContents.mainFrame&&event.senderFrame.url===entry)?.[0];
  protocol.handle('zoomtime',request=>{
    const asset=request.url===entry?'index.html':request.url==='zoomtime://app/main_window/renderer.js'?'renderer.js':request.url==='zoomtime://app/main_window/index.css'?'index.css':null;
    return asset?new Response(readFileSync(join(root,'out/media-tests',asset)),{headers:{'Content-Type':asset.endsWith('.html')?'text/html':asset.endsWith('.css')?'text/css':'text/javascript','Content-Security-Policy':CONTENT_SECURITY_POLICY,'Permissions-Policy':CALL_PERMISSIONS_POLICY}}):new Response('',{status:404});
  });
  session.defaultSession.setPermissionCheckHandler((contents,permission,_origin,details)=>allowCallMedia(permission,details.requestingUrl??'',entry,details.isMainFrame,[...windows].some(([role,w])=>w.webContents===contents&&authorized.has(role)),details.mediaType?[details.mediaType]:[]));
  session.defaultSession.setPermissionRequestHandler((contents,permission,callback,details)=>callback(allowCallMedia(permission,details.requestingUrl,entry,details.isMainFrame,[...windows].some(([role,w])=>w.webContents===contents&&authorized.has(role)),details.mediaTypes??[])));
  const leases=new Map();
  ipcMain.handle('harness:authorize',(event,action)=>{
    const role=roleOf(event),call=server.coordinator.snapshot;assert.ok(role);const self=member(role).id,own=call?.members.find(m=>m.id===self);
    if(action==='check'||action==='permission-probe')assert.ok(!own||!['joined','invited'].includes(own.status));
    else if(action.action==='call'){assert.ok(!call&&action.targetIds.length&&action.targetIds.every(id=>id!==self&&server.coordinator.isOnline(id)));leases.set(role,action);}
    else if(action.action==='accept'){assert.ok(own?.status==='invited'&&call.id===action.callId&&own.invitationId===action.invitationId);leases.set(role,action);}
    else assert.ok(['camera','devices'].includes(action.action)&&own?.status==='joined'&&authorized.has(role)&&call.id===action.callId);
    authorized.add(role);
  });
  ipcMain.handle('harness:release',event=>{const role=roleOf(event);assert.ok(role);authorized.delete(role);leases.delete(role);});
  server = await startSignaling(group, 0);
  ipcMain.handle('harness:send', (event, message) => {
    const role=roleOf(event);assert.ok(role);
    if(message.type==='request'||message.type==='accept')assert.ok(authorized.has(role)&&leases.get(role)?.operationId===message.operationId);
    if(message.type==='request'&&dropRequests.delete(role))return;
    if(message.type in traffic[role])traffic[role][message.type]++;
    assert.equal(clients.get(role).send(message),true);
  });
  ipcMain.on('harness:result', (event, result) => {
    const role = [...windows].find(([,w]) => w.webContents === event.sender)?.[0];
    if (result.type === 'echo-probe') echoResults.set(role,result);
    if (result.type === 'echo-change') echoChanges.set(role,result);
    if (result.type === 'ready') ready.add(role); else { reports.set(role, result); if(result.type==='report')identityReports.set(role,result); if(result.type==='capture-pending')pendingCaptures.add(role); if(result.type==='permission-probe')permissionResults.set(role,result); if(result.type==='quality')qualityResults.set(role,result); if(result.type==='check')checkResults.set(role,result); if(result.type==='check-race')checkRaceResults.set(role,result); if(result.type==='screen-share')screenShareResults.set(role,result); }
  });
  const makeWindow=async role=>{
    const window = new BrowserWindow({ width: 400, height: 300, show: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required', preload: join(root, 'tests/media-preload.cjs') } });
    windows.set(role, window); await window.loadURL(entry);
  };
  for(const role of ['host','guest'])await makeWindow(role);
  await wait(() => ready.size === 2, 'Both real browser contexts must initialize');
  const connect = role => {
    const client = new SignalingClient(`ws://127.0.0.1:${server.port}/zoomtime`, member(role).token,
      message => {
        if(message.type === 'description') { const timer = setTimeout(()=>{timers.delete(timer);windows.get(role).webContents.send('harness:event', message);},200); timers.add(timer); }
        else windows.get(role).webContents.send('harness:event', message);
      }, () => {});
    clients.set(role, client); client.start();
  };
  for (const role of ['host', 'guest']) connect(role);
  const action = (role, action, extra={}) => windows.get(role).webContents.send('harness:event', { type: 'action', action, ...extra });
  const report = async () => { identityReports.clear(); for (const role of ['host','guest']) action(role,'report'); await wait(()=>identityReports.size===2,'Collect peer identity reports'); snapshot=new Map(identityReports); };
  await wait(() => server.coordinator.isOnline(member('host').id) && server.coordinator.isOnline(member('guest').id), 'Both roles authenticate');
  action('host','probe-permissions');await wait(()=>permissionResults.has('host'),'Real getUserMedia permission probe finishes');
  assert.deepEqual(permissionResults.get('host'),{type:'permission-probe',denied:true,kinds:['audio','video']});
  action('host','probe-echo'); await wait(()=>echoResults.has('host'),'Probe bundled Chromium system-audio cancellation with fake microphone');
  const echoProbe=echoResults.get('host');
  assert.ok(['all','unavailable'].includes(echoProbe.status));
  if(echoProbe.status==='all')assert.equal(echoProbe.setting,'all');
  console.log('GENERATED_MIC_ECHO_PROBE:',JSON.stringify(echoProbe));
  action('host','check-start-experimental'); await wait(()=>checkResults.get('host')?.state.active,'Experimental device check remains usable on unsupported generated tracks');
  assert.equal(checkResults.get('host').state.speakerEcho,'unavailable');
  action('host','check-stop'); await wait(()=>checkResults.get('host')?.liveTracks===0,'Experimental check releases all tracks');
  action('host','echo-on');
  action('host','check-start'); await wait(()=>checkResults.get('host')?.state.active&&checkResults.get('host')?.state.level>0,'Local check previews camera and measures generated microphone input');
  assert.equal(checkResults.get('host').state.listening,false); assert.equal(checkResults.get('host').monitorGain,0,'Microphone monitor must start at zero volume'); assert.equal(checkResults.get('host').liveTracks,2); assert.ok(checkResults.get('host').videoHeight>0);
  assert.equal(server.coordinator.snapshot,null,'A local check must never create a call');
  action('host','check-listen'); await wait(()=>checkResults.get('host')?.state.listening===true,'Explicit listening enables audio monitor');
  assert.ok(checkResults.get('host').monitorGain>0&&checkResults.get('host').monitorGain<=0.61);
  action('host','check-silence'); await wait(()=>checkResults.get('host')?.state.listening===false,'Listening can be disabled');
  assert.equal(checkResults.get('host').monitorGain,0,'Turning listening off must silence the audio graph');
  action('host','check-listen-race'); await wait(()=>checkRaceResults.has('host'),'Delayed monitoring enable finishes after a newer off action');
  assert.equal(checkRaceResults.get('host').state.listening,false,'A late enable must never undo a newer Off action');
  assert.equal(checkRaceResults.get('host').monitorGain,0);
  action('host','check-stop'); await wait(()=>checkResults.get('host')?.liveTracks===0&&!checkResults.get('host')?.state.active,'Stopping device check releases tracks');
  action('host','check-delay'); await wait(()=>pendingCaptures.has('host'),'Device check capture is pending');
  action('host','check-stop'); action('host','release-capture'); await report();
  assert.equal(snapshot.get('host').liveTracks,0,'A cancelled device check discards late media tracks');
  pendingCaptures.delete('host');
  action('host','check-fail'); await wait(()=>!!checkResults.get('host')?.state.error,'Device check permission/device errors are actionable');
  assert.equal(checkResults.get('host').liveTracks,0); assert.equal(checkResults.get('host').state.active,false);
  action('host','check-start'); await wait(()=>checkResults.get('host')?.state.active,'Device check can restart after failure');
  action('host','check-stop'); await wait(()=>checkResults.get('host')?.liveTracks===0,'Repeated check releases devices');
  if (process.argv.includes('--check-only')) { console.log('DEVICE_CHECK_TEST_PASS: camera, meter, explicit monitor, latest Off wins, stop, late capture cancellation, failure and retry; generated devices, no hardware.'); return; }
  action('host','screen-share');
  await wait(()=>screenShareResults.has('host'),'Screen-share decode produces a result');
  const screenShare=screenShareResults.get('host');
  assert.equal(screenShare.trackAppeared,true,`ScreenShare decodes encoded H.264 into a track (${JSON.stringify(screenShare)})`);
  assert.equal(screenShare.trackLive,true,'The decoded screen track is live');
  assert.equal(screenShare.trackAfterStop,'ended','Stopping ScreenShare ends its track');
  const requestStarted=Date.now();dropRequests.add('host');action('host','start');await wait(()=>reports.get('host')?.liveTracks===2,'Outgoing capture awaits a deliberately lost call request');
  await wait(()=>reports.get('host')?.liveTracks===0,'Lost call-request acknowledgement must end capture within 30 seconds',35000);
  const requestTimeoutMs=Date.now()-requestStarted;
  windows.get('host').webContents.send('harness:event', { type: 'action', action: 'start' });
  await wait(() => phase() === 'connected', 'Real local WebRTC must connect in both directions');
  await wait(() => [...reports.values()].filter(r => r.videoHeight > 0).length === 2, 'Both partners decode real synthetic video');
  await wait(() => [...reports.values()].filter(r => r.state?.stats?.receivedAudioPackets > 0).length === 2, 'Both partners receive actual audio packets');
  await report();
  for (const result of snapshot.values()) { assert.equal(result.peerState, 'connected'); assert.equal(result.liveTracks, 2); }
  assert.equal(snapshot.get('host').state.speakerEcho,'unavailable','Unsupported experimental cancellation keeps the normal generated-media call working');
  const mediaStatistics=[...snapshot].map(([role,result])=>({role,stats:result.state.stats}));
  action('host','use-device-video'); await wait(()=>reports.get('host')?.state?.stats?.captureHeight===720,'Initial HD camera preference reaches real generated getUserMedia track');
  for (const [quality,width,height] of [['1080',1920,1080],['360',640,360],['720',1280,720]]) {
    qualityResults.clear(); action('host',`quality${quality}`);
    await wait(()=>qualityResults.has('host'),'Quality constraints complete');
    assert.equal(qualityResults.get('host').capture.width,width); assert.equal(qualityResults.get('host').capture.height,height);
    await report(); assert.equal(snapshot.get('host').samePeer,true); assert.equal(snapshot.get('host').liveTracks,2);
  }
  qualityResults.clear(); action('host','fail-quality'); await wait(()=>qualityResults.has('host'),'A camera quality failure is actionable');
  assert.equal(qualityResults.get('host').failed,true); assert.equal(qualityResults.get('host').capture.height,720);
  action('host','camera'); await wait(()=>mediaOf('host').video===false,'Disable camera after failed quality change');
  action('host','camera'); await wait(()=>reports.get('host')?.state?.stats?.captureHeight===720,'Failed quality must not become the preference for reacquired camera');
  action('host','use-canvas-video'); await wait(()=>reports.get('host')?.state?.stats?.captureHeight===360,'Return to synthetic canvas for controlled freeze tests');
  const callId = server.coordinator.snapshot.id;
  windows.get('host').webContents.send('harness:event', { v:CALL_PROTOCOL_VERSION, type:'ice', callId, pairId:server.coordinator.snapshot.pairs[0].id, generation:999, candidate:null,fromId:member('guest').id });
  windows.get('host').setMinimumSize(160,90); windows.get('host').setBounds({width:160,height:90}); windows.get('host').setBounds({width:400,height:300});
  await report(); assert.ok([...snapshot.values()].every(r=>r.samePeer&&r.transceivers===3));
  clients.get('guest').stop(); await wait(()=>phase()==='reconnecting','Observe real signaling outage');
  connect('guest'); await wait(()=>phase()==='connected','Resume the authenticated existing call');
  assert.equal(server.coordinator.snapshot.id,callId); await report(); assert.ok([...snapshot.values()].every(r=>r.samePeer));
  server.coordinator.receive(member('guest').id,{v:CALL_PROTOCOL_VERSION,type:'recover',callId,pairId:server.coordinator.snapshot.pairs[0].id,generation:generation()},Date.now());
  await wait(()=>phase()==='connected'&&generation()===2,'Host-led ICE restart finishes using the original peers');
  await report(); assert.ok([...snapshot.values()].every(r=>r.samePeer&&r.transceivers===3));
  windows.get('host').webContents.send('harness:event', { type: 'action', action: 'camera' });
  await wait(() => mediaOf('host').video === false && reports.get('host')?.liveTracks === 1, 'Camera off releases its actual track');
  windows.get('host').webContents.send('harness:event', { type: 'action', action: 'camera' });
  await wait(() => mediaOf('host').video === true && reports.get('host')?.liveTracks === 2, 'Camera on replaces the existing sender track');
  windows.get('host').webContents.send('harness:event', { type: 'action', action: 'mute' });
  await wait(() => mediaOf('host').audio === false, 'Mute disables transmitted audio');
  action('host','lose-camera'); await wait(()=>reports.get('host')?.state?.error?.includes('disconnected'),'Report a disappeared device');
  action('host','recover-devices'); await wait(()=>reports.get('host')?.liveTracks===2&&!reports.get('host')?.state.error,'Reacquire default devices without a second peer');
  await report(); assert.ok([...snapshot.values()].every(r=>r.samePeer)); assert.equal(snapshot.get('host').unsafeAudioReplacement,false,'Device recovery must disable a muted microphone BEFORE attaching it to its live sender');
  windows.get('host').webContents.send('harness:event', { type: 'action', action: 'hangup' });
  await wait(() => server.coordinator.snapshot === null && [...reports.values()].every(r => r.liveTracks === 0), 'Hangup closes both peers and releases all local tracks');
  action('host','delay-start'); await wait(()=>pendingCaptures.has('host'),'Capture request is deliberately pending');
  action('host','hangup'); action('host','release-capture');
  await report();
  await wait(()=>reports.get('host')?.liveTracks===0,'Late capture results must release all tracks');
  assert.equal(server.coordinator.snapshot,null);
  action('guest','delay-next-capture');action('host','start');
  await wait(()=>pendingCaptures.has('guest'),'Incoming acceptance is awaiting capture');
  action('host','hangup');await wait(()=>server.coordinator.snapshot===null&&reports.get('guest')?.state?.connection==='ended','Caller cancellation reaches the pending callee');
  action('guest','release-capture');await report();assert.ok([...reports.values()].every(r=>r.liveTracks===0));
  action('host','fail-video-start');await wait(()=>reports.get('host')?.state?.audioOnlyOffered,'Camera failure offers explicit audio-only continuation');
  assert.equal(server.coordinator.snapshot,null);action('host','audio-only-start');
  await wait(()=>phase()==='connected','Explicit audio-only continuation connects');
  assert.equal(mediaOf('host').video,false);await report();assert.equal(reports.get('host').liveTracks,1);
  action('host','camera');await wait(()=>mediaOf('host').video===true,'Audio-only call can enable camera on its existing sender');
  action('host','hangup');await wait(()=>server.coordinator.snapshot===null&&[...reports.values()].every(r=>r.liveTracks===0),'Audio-only call ends cleanly');
  action('host','fail-audio-start');await wait(()=>reports.get('host')?.state?.error?.includes('Microphone unavailable'),'Microphone denial is actionable');
  assert.equal(server.coordinator.snapshot,null);assert.equal(reports.get('host').liveTracks,0);assert.equal(reports.get('host').state.audioOnlyOffered,false);
  for(const role of ['host','guest'])action(role,'reset-reference'); action('guest','start');
  await wait(()=>phase()==='connected','Second call starts after cancellation with the host still offering');
  await wait(()=>reports.get('guest')?.state?.stats?.receivedVideoFrames>0,'Second call receives video before the freeze');
  action('host','freeze-video');await wait(()=>reports.get('guest')?.state?.stale===true,'Media statistics detect frozen video',8000);
  const staleStarted=Date.now();
  await wait(()=>{assert.ok((generation()??2)<=2,'One frozen-video outage must not cause repeated ICE restarts');return server.coordinator.snapshot===null&&[...reports.values()].every(r=>r.liveTracks===0);},'Frozen video exhausts bounded recovery and releases both captures',35000);
  const staleRecoveryMs=Date.now()-staleStarted;
  action('guest','disable-auto-accept'); action('host','start');
  await wait(()=>phase()==='ringing','Unanswered call rings');
  const ringStarted=Date.now();
  await wait(()=>server.coordinator.snapshot===null&&[...reports.values()].every(r=>r.liveTracks===0),'Real 60-second ring timeout releases both captured tracks',65000);
  assert.ok(Date.now()-ringStarted>=59000,'The ringing test must use real elapsed time');
  // Exercise the same renderer/engine at every supported group size.
  action('guest','enable-auto-accept');
  for(const role of roles.slice(2)){await makeWindow(role);connect(role);}
  await wait(()=>ready.size===5&&group.members.every(m=>server.coordinator.isOnline(m.id)),'All five real browser contexts authenticate');
  const collect=async targets=>{identityReports.clear();for(const role of targets)action(role,'report');await wait(()=>targets.every(role=>identityReports.has(role)),'Collect every mesh endpoint');return new Map(targets.map(role=>[role,identityReports.get(role)]));};
  const usable=async targets=>{
    const end=Date.now()+32000;
    while(true){const rows=await collect(targets);if([...rows.values()].every(r=>r.liveTracks===2&&r.videoCount===targets.length-1&&r.peers.length===targets.length-1&&r.peers.every(p=>p.connection==='connected'&&p.transceivers===3&&p.videoHeight>0&&p.stats.receivedAudioPackets>0&&p.stats.receivedVideoFrames>0&&p.stats.decodedVideoFrames>0)))return rows;assert.ok(Date.now()<end,'Every directed mesh link must deliver actual audio/video');await new Promise(r=>setTimeout(r,100));}
  };
  action('host','start',{targetIds:[member('guest').id]});await wait(()=>phase()==='connected','Two-person mesh connects');
  let meshRows=await usable(roles.slice(0,2));const beforeGrowth=meshRows;
  action('host', 'start-screen');
  await wait(() => mediaOf('host')?.screen === true, 'Screen has independent signaling state');
  action('host','output-volume',{volume:50});action('host','participant-volume',{participantId:member('guest').id,volume:40});
  for(let count=3;count<=5;count++){
    action('guest','invite',{targetIds:[member(roles[count-1]).id]});
    await wait(()=>server.coordinator.snapshot?.pairs.length===count*(count-1)/2&&phase()==='connected',`Grow existing call to ${count}`);
    meshRows=await usable(roles.slice(0,count));
    for(const role of ['host','guest']){const original=beforeGrowth.get(role);assert.deepEqual(meshRows.get(role).localTrackIds,original.localTrackIds);assert.equal(meshRows.get(role).acquisitions,original.acquisitions);assert.equal(meshRows.get(role).peers.find(p=>p.id===member(role==='host'?'guest':'host').id).identity,original.peers[0].identity);}
  }
  assert.ok([...meshRows.values()].every(r=>r.peers.length===4&&r.videoCount===4));
  const shareDeadline = Date.now() + 15000;
  while (true) {
    meshRows = await collect(roles);
    if (roles.slice(1).every(role => meshRows.get(role).peers.some(p => p.id === member('host').id && p.screenWidth > 0 && p.videoHeight > 0))) break;
    assert.ok(Date.now() < shareDeadline, 'All four viewers decode the screen and camera on their existing peers');
    await new Promise(r => setTimeout(r, 100));
  }
  const sharing = meshRows.get('host');
  assert.deepEqual(sharing.localTrackIds, beforeGrowth.get('host').localTrackIds);
  assert.equal(sharing.peers.find(p => p.id === member('guest').id).identity, beforeGrowth.get('host').peers[0].identity);
  assert.ok(sharing.peers.every(p => p.videoBitrates[0] === 600000 && p.videoBitrates[1] === 2400000));
  action('host', 'end-screen-source');
  await wait(() => !mediaOf('host')?.screen, 'Ending the source stops sharing without ending video');
  meshRows = await collect(roles);
  assert.equal(meshRows.get('host').screenTrackState, 'ended');
  assert.ok(meshRows.get('host').peers.every(p => p.videoBitrates[0] === 0));
  console.log('SCREEN_SHARE_TEST_PASS: all four viewers decode separate camera and screen; caps, continuity and source stop verified.');
  for(const p of meshRows.get('host').peers)assert.equal(p.volume,p.id === member('guest').id ? 0.2 : 0.5,'Existing and newly joined participants use overall × individual volume');
  for(const role of roles.slice(1))assert.ok(meshRows.get(role).peers.every(p=>p.volume===1),'Local listening controls never change others’ output');
  action('host','participant-volume',{participantId:member('guest5').id,volume:0});meshRows=await usable(roles);assert.equal(meshRows.get('host').peers.find(p=>p.id===member('guest5').id).volume,0);
  const beforePin=meshRows.get('host');action('host','pin',{participantId:member('guest3').id});meshRows=await usable(roles);
  assert.deepEqual(meshRows.get('host').peers.map(p=>p.identity),beforePin.peers.map(p=>p.identity));assert.equal(meshRows.get('host').videoCount,4);
  assert.deepEqual(meshRows.get('host').peers.map(p=>[p.videoIdentity,p.volume]),beforePin.peers.map(p=>[p.videoIdentity,p.volume]),'Pinning preserves volume and playback element identity');
  assert.equal(meshRows.get('host').peers.filter(p=>p.hidden).length,3,'Product CSS must actually hide three unpinned tiles');
  const pinnedStart=meshRows;await new Promise(resolve=>setTimeout(resolve,6000));meshRows=await collect(roles);
  for(const [role,row] of meshRows)for(const peer of row.peers){
    const before=pinnedStart.get(role).peers.find(p=>p.id===peer.id);
    assert.ok(peer.stats.receivedAudioPackets>before.stats.receivedAudioPackets,'Every audio path must keep progressing while pinned');
    assert.ok(peer.stats.receivedVideoFrames>before.stats.receivedVideoFrames,'Hidden videos must keep receiving frames');
    assert.equal(row.state.peers[peer.id].stale,false,'Pinning must not trigger an outage');
  }
  action('host','pin');action('host','output-volume',{volume:0});meshRows=await usable(roles);assert.ok(meshRows.get('host').peers.every(p=>p.volume===0));
  action('host','output-volume',{volume:100});meshRows=await usable(roles);for(const p of meshRows.get('host').peers)assert.equal(p.volume,p.id === member('guest').id ? 0.4 : p.id === member('guest5').id ? 0 : 1);
  const beforeEcho=meshRows.get('host'),echoCallId=server.coordinator.snapshot.id,echoPairs=server.coordinator.snapshot.pairs.map(p=>[p.id,p.generation]);
  action('host','mute');await wait(()=>mediaOf('host')?.audio===false,'Mute before live echo changes');
  let echoAcquisitions=beforeEcho.acquisitions;
  for(const enabled of [false,true,false]){
    echoChanges.delete('host');action('host',enabled?'echo-live-on':'echo-live-off');await wait(()=>echoChanges.get('host')?.enabled===enabled,'Live echo microphone replacement completes');
    meshRows=await usable(roles);const row=meshRows.get('host');
    assert.equal(row.acquisitions,++echoAcquisitions);assert.deepEqual(row.cameraTrackIds,beforeEcho.cameraTrackIds);assert.deepEqual(row.audioEnabled,[false]);assert.equal(row.unsafeAudioReplacement,false);
    assert.deepEqual(row.peers.map(p=>[p.id,p.identity,p.videoIdentity,p.volume]),beforeEcho.peers.map(p=>[p.id,p.identity,p.videoIdentity,p.volume]));
    assert.equal(server.coordinator.snapshot.id,echoCallId);assert.deepEqual(server.coordinator.snapshot.pairs.map(p=>[p.id,p.generation]),echoPairs);
  }
  action('host','mute');await wait(()=>mediaOf('host')?.audio===true,'Unmute after live echo changes');await usable(roles);
  const affected=server.coordinator.snapshot.pairs.find(p=>p.a===member('guest').id&&p.b===member('guest3').id);
  const healthyGenerations=new Map(server.coordinator.snapshot.pairs.filter(p=>p.id!==affected.id).map(p=>[p.id,p.generation]));
  action('guest','pause-peer-video',{participantId:member('guest3').id});await wait(()=>server.coordinator.snapshot?.pairs.find(p=>p.id===affected.id)?.generation===2,'One failed guest-to-guest video link restarts independently',15000);
  for(const p of server.coordinator.snapshot.pairs)if(p.id!==affected.id)assert.equal(p.generation,healthyGenerations.get(p.id));
  action('guest','resume-peer-video',{participantId:member('guest3').id});await wait(()=>phase()==='connected','Restored pair recovers without replacing healthy connections');meshRows=await usable(roles);
  action('host','hangup');await wait(()=>server.coordinator.snapshot?.pairs.length===6&&reports.get('host')?.liveTracks===0,'Host leaves media while four guests keep their call');assert.equal(server.coordinator.isOnline(member('host').id),true);await usable(roles.slice(1));
  action('guest','invite',{targetIds:[member('host').id]});await wait(()=>server.coordinator.snapshot?.pairs.length===10&&phase()==='connected','Fresh invitation rejoins the host');await usable(roles);
  action('guest5','hangup');await wait(()=>server.coordinator.snapshot?.pairs.length===6,'One guest leaves without ending the group');await usable(roles.slice(0,4));
  action('guest','invite',{targetIds:[member('guest5').id]});await wait(()=>server.coordinator.snapshot?.pairs.length===10&&phase()==='connected','Fresh invitation rejoins a departed guest');meshRows=await usable(roles);
  server.coordinator.end('pairing-reset');await wait(()=>roles.every(role=>reports.get(role)?.liveTracks===0),'All five contexts release their shared captures');
  const output=join(root,'out/verification');mkdirSync(output,{recursive:true});
  writeFileSync(join(output,'media-integration.json'),JSON.stringify({timestamp:new Date().toISOString(),durationMs:Date.now()-startedAt,versions:process.versions,architecture:process.arch,
    generatedMedia:true,singleMac:true,iceServers:[],groupSizes:[2,3,4,5],meshEndpoints:[...meshRows].map(([role,r])=>({role,peers:r.peers})),requestTimeoutMs,staleRecoveryMs,ringTimeoutMs:Date.now()-ringStarted,mediaStatistics,
    checks:['local camera/microphone check, meter, opt-in monitor, stop, late cancellation, error and retry','real getUserMedia denies before and succeeds after explicit permission authorization using generated test devices','bidirectional decoded video and audio packets','720p/1080p/360p apply to real generated camera without replacing peer or leaking tracks','early ICE','stale generation','same peers on resize/signaling recovery/ICE restart','camera stop and sender replacement','mute preserved before device replacement','outgoing and incoming late capture cancellation','explicit audio-only fallback','microphone denial','lost request cleanup','second call','frozen-video detection with one restart and bounded recovery cleanup','real 60-second ring timeout','all captured tracks released','two to five participants with all ten bidirectional links','one capture reused during growth','pin preserves all remote streams','overall and participant volume multiply locally on existing playback elements, including new participants, zero volume and pinning','live echo on/off replaces only the muted microphone across four persistent peers without call/pair/generation/volume changes','isolated guest-to-guest recovery','host media departure and fresh-invitation rejoin'],
    pending:['hardware capture/routing','actual two-Mac/two-network call','native full-screen movie on partner Mac','three-hour session','downloaded installation/update']},null,2)+'\n');
  console.log('MEDIA_TEST_PASS: real local WebRTC, bidirectional audio/video, early ICE, stale generation, persistent peers on resize/reconnect/ICE restart, camera off/on, mute preserved during recovery, outgoing/incoming late capture cancellation, explicit audio-only fallback, microphone denial, second call, real 60-second ring timeout and cleanup. Two-Mac/network/hardware acceptance remains untested.');
}).catch(error => { console.error('MEDIA_TEST_FAIL:', error.message, JSON.stringify({ phase: phase(), traffic, reports: [...reports] })); process.exitCode = 1; }).finally(async () => {
  for (const client of clients.values()) client.stop(); if (server) await server.close();
  for (const timer of timers)clearTimeout(timer);
  for (const window of windows.values()) window.destroy(); app.exit(process.exitCode || 0);
});
