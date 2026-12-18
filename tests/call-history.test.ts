import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CALL_HISTORY_RETENTION_MS,
  CallHistoryTracker,
  pruneCallHistory,
  readCallHistory,
  writeCallHistory,
  type CallHistoryEntry,
} from '../src/call-history.ts';
import type { CallingState } from '../src/calling-state.ts';
import type { CallMember } from '../src/protocol.ts';

function callMember(
  id: string,
  status: 'invited' | 'joined',
  invitationId: string | null = null,
): CallMember {
  return {
    id,
    status,
    invitationId,
    invitedById: null,
    expiresAt: null,
    operationId: null,
    media: { audio: status === 'joined', video: status === 'joined' },
  };
}

function callingState(patch: Partial<CallingState> = {}): CallingState {
  return {
    role: 'host',
    selfId: 'host-1',
    hostId: 'host-1',
    groupId: 'group-1',
    endpoint: 'wss://mac.tail.ts.net:8443/zoomtime',
    members: [
      { id: 'host-1', name: 'Cem', online: true },
      { id: 'guest-1', name: 'Oyku', online: true },
      { id: 'guest-2', name: 'Alex', online: true },
    ],
    busy: false,
    network: { state: 'online', message: 'Connected' },
    call: null,
    error: null,
    ...patch,
  };
}

test('call history prunes entries older than 90 days, sorts newest first, and persists with 0600 permissions', () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  const old: CallHistoryEntry = {
    id: 'old',
    participants: ['Oyku'],
    direction: 'incoming',
    outcome: 'completed',
    startedAt: now - CALL_HISTORY_RETENTION_MS - 1_000,
    durationMs: 120_000,
  };
  const recent: CallHistoryEntry = {
    id: 'recent',
    participants: ['Oyku'],
    direction: 'outgoing',
    outcome: 'completed',
    startedAt: now - 3_600_000,
    durationMs: 65_000,
  };
  const missed: CallHistoryEntry = {
    id: 'missed',
    participants: ['Alex'],
    direction: 'incoming',
    outcome: 'missed',
    startedAt: now - 60_000,
    durationMs: 0,
  };

  assert.deepEqual(
    pruneCallHistory([old, recent, missed], now).map((e) => e.id),
    ['missed', 'recent'],
  );

  const dir = mkdtempSync(join(tmpdir(), 'zoomtime-history-'));
  const file = join(dir, 'call-history.json');
  assert.equal(writeCallHistory(file, [old, recent, missed], now), true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(
    readCallHistory(file, now).map((e) => e.id),
    ['missed', 'recent'],
  );

  const corrupt = join(dir, 'corrupt.json');
  writeFileSync(corrupt, '{bad-json');
  assert.deepEqual(readCallHistory(corrupt, now), []);
});

test('CallHistoryTracker records completed, missed, declined, and cancelled calls accurately', () => {
  let clock = 1_700_000_000_000;
  const tracker = new CallHistoryTracker(() => clock);

  // 1. Missed incoming call
  assert.equal(
    tracker.observe(
      callingState({
        call: {
          id: 'c1',
          callerId: 'guest-1',
          members: [
            callMember('guest-1', 'joined'),
            callMember('host-1', 'invited', 'inv-1'),
          ],
          pairs: [],
        },
      }),
    ),
    null,
  );
  clock += 30_000;
  const missed = tracker.observe(callingState({ call: null }));
  assert.ok(missed);
  assert.equal(missed.direction, 'incoming');
  assert.equal(missed.outcome, 'missed');
  assert.deepEqual(missed.participants, ['Oyku']);
  assert.equal(missed.durationMs, 0);

  // 2. Declined incoming call
  clock += 10_000;
  tracker.observe(
    callingState({
      call: {
        id: 'c2',
        callerId: 'guest-2',
        members: [
          callMember('guest-2', 'joined'),
          callMember('host-1', 'invited', 'inv-2'),
        ],
        pairs: [],
      },
    }),
  );
  tracker.markDeclined('c2');
  clock += 4_000;
  const declined = tracker.observe(callingState({ call: null }));
  assert.ok(declined);
  assert.equal(declined.outcome, 'declined');
  assert.deepEqual(declined.participants, ['Alex']);

  // 3. Completed outgoing group call with duration
  clock += 10_000;
  tracker.observe(
    callingState({
      call: {
        id: 'c3',
        callerId: 'host-1',
        members: [
          callMember('host-1', 'joined'),
          callMember('guest-1', 'invited', 'inv-3'),
        ],
        pairs: [],
      },
    }),
  );
  clock += 5_000;
  tracker.observe(
    callingState({
      call: {
        id: 'c3',
        callerId: 'host-1',
        members: [
          callMember('host-1', 'joined'),
          callMember('guest-1', 'joined'),
          callMember('guest-2', 'joined'),
        ],
        pairs: [],
      },
    }),
  );
  clock += 95_000;
  const completed = tracker.observe(callingState({ call: null }));
  assert.ok(completed);
  assert.equal(completed.direction, 'outgoing');
  assert.equal(completed.outcome, 'completed');
  assert.equal(completed.durationMs, 95_000);
  assert.deepEqual(completed.participants, ['Oyku', 'Alex']);

  // 4. Cancelled outgoing call
  clock += 10_000;
  tracker.observe(
    callingState({
      call: {
        id: 'c4',
        callerId: 'host-1',
        members: [
          callMember('host-1', 'joined'),
          callMember('guest-1', 'invited', 'inv-4'),
        ],
        pairs: [],
      },
    }),
  );
  tracker.markCancelled('c4');
  clock += 2_000;
  const cancelled = tracker.observe(callingState({ call: null }));
  assert.ok(cancelled);
  assert.equal(cancelled.direction, 'outgoing');
  assert.equal(cancelled.outcome, 'cancelled');
  assert.equal(cancelled.durationMs, 0);
});
