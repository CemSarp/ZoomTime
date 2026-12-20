import { CALL_PROTOCOL_VERSION } from '../src/protocol.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvedEndpoint, normalizeEndpointInput, parseClientMessage, parseInvitation, parseServerMessage } from '../src/protocol.ts';

test('normalizeEndpointInput accepts canonical WSS URLs or bare Tailscale hostnames only', () => {
  assert.equal(normalizeEndpointInput('  My-Mac-9.tail123.ts.net.  '), 'wss://my-mac-9.tail123.ts.net:8443/zoomtime');
  assert.equal(normalizeEndpointInput('wss://my-mac-9.tail123.ts.net:8443/zoomtime'), 'wss://my-mac-9.tail123.ts.net:8443/zoomtime');
  for (const bad of ['', '   ', 'evil.example', 'https://my-mac.tail.ts.net:8443/zoomtime', 'my-mac.tail.ts.net/path', 'my-mac.tail.ts.net:9999', null, 42]) {
    assert.equal(normalizeEndpointInput(bad), null);
  }
});
test('pairing accepts only a canonical private Tailscale WSS endpoint', () => {
  assert.equal(approvedEndpoint('wss://my-mac.example-tail.ts.net:8443/zoomtime'), 'wss://my-mac.example-tail.ts.net:8443/zoomtime');
  for (const endpoint of ['ws://my-mac.example-tail.ts.net:8443/zoomtime', 'wss://evil.test:8443/zoomtime',
    'wss://example.ts.net.evil.test:8443/zoomtime', 'wss://example.ts.net:8443/zoomtime?token=secret',
    'wss://user:secret@example.ts.net:8443/zoomtime', 'wss://example.ts.net/zoomtime',
    'wss://example.ts.net:8443/elsewhere', 'wss://example.ts.net:8443/zoomtime#x', null, {}]) {
    assert.equal(approvedEndpoint(endpoint), null);
  }
});
test('invitations validate version, role, endpoint and canonical 32-byte credential', () => {
  const invitation = { app: 'ZoomTime', v: 1, role: 'guest', endpoint: 'wss://mac.tail.ts.net:8443/zoomtime', token: 'a'.repeat(42) + 'A' };
  assert.deepEqual(parseInvitation(invitation), invitation);
  for (const change of [{ v: 2 }, { role: 'host' }, { token: 'short' }, { token: 'a'.repeat(43) },
    { endpoint: 'ws://127.0.0.1:47831/zoomtime' }, { extra: 'unexpected' }]) {
    assert.equal(parseInvitation({ ...invitation, ...change }), null);
  }
});
test('only bounded current messages with exact identities cross the signaling boundary', () => {
  const callId = '01234567-0123-4123-8123-0123456789ab', pairId = '01234567-0123-4123-8123-0123456789ac';
  const base = { v: CALL_PROTOCOL_VERSION, callId, pairId, generation: 1 };
  for (const message of [{v:CALL_PROTOCOL_VERSION,type:'request',operationId:pairId,targetIds:[callId]},{v:CALL_PROTOCOL_VERSION,type:'sync'},
    {...base,type:'description',description:{type:'offer',sdp:'v=0\r\n'}},{...base,type:'ice',candidate:{candidate:'candidate:1',sdpMid:'0',sdpMLineIndex:0}},
    {...base,type:'ice',candidate:null},{v:CALL_PROTOCOL_VERSION,type:'media',callId,audio:true,video:false,screen:true},{v:CALL_PROTOCOL_VERSION,type:'hangup',callId},
    {v:CALL_PROTOCOL_VERSION,type:'accept',callId,invitationId:pairId,operationId:callId}]) assert.deepEqual(parseClientMessage(message),message);
  for(const message of [null,[],{v:1,type:'sync'},{v:2,type:'sync'},{v:CALL_PROTOCOL_VERSION,type:'request',operationId:pairId,targetIds:[callId,callId]},
    {v:CALL_PROTOCOL_VERSION,type:'sync',role:'host'},{...base,type:'description',generation:-1,description:{type:'offer',sdp:'v=0'}},
    {...base,type:'description',description:{type:'rollback',sdp:''}},{...base,type:'ice',candidate:{candidate:42}},
    {v:CALL_PROTOCOL_VERSION,type:'media',callId,audio:'yes',video:false},{v:CALL_PROTOCOL_VERSION,type:'media',callId,audio:true,video:false,screen:'true'},{v:CALL_PROTOCOL_VERSION,type:'accept',callId,invitationId:'stale',operationId:pairId},
    {...base,type:'description',fromId:callId,description:{type:'offer',sdp:'v=0'}},
    {...base,type:'description',description:{type:'offer',sdp:'x'.repeat(65_536)}}])assert.equal(parseClientMessage(message),null);
  const signal={...base,type:'ice',candidate:null,fromId:callId};assert.deepEqual(parseServerMessage(signal),signal);
  assert.equal(parseServerMessage({...signal,fromId:'host'}),null);
});
