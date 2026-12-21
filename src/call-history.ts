import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import type { CallingState } from './calling-state.ts';

export type CallDirection = 'incoming' | 'outgoing';
export type CallOutcome = 'completed' | 'missed' | 'declined' | 'cancelled';

export interface CallHistoryEntry {
  id: string;
  participants: string[];
  direction: CallDirection;
  outcome: CallOutcome;
  startedAt: number;
  durationMs: number;
}

export const CALL_HISTORY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_CALL_HISTORY_ENTRIES = 500;
const MAX_CALL_HISTORY_BYTES = 512 * 1024;

function sanitizeLabel(value: unknown): string {
  if (typeof value !== 'string') return '';
  return Array.from(value)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join('')
    .trim()
    .slice(0, 80);
}

function decodeEntry(value: unknown): CallHistoryEntry | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const id = sanitizeLabel(raw.id);
  const direction =
    raw.direction === 'incoming' || raw.direction === 'outgoing'
      ? raw.direction
      : null;
  const outcome =
    raw.outcome === 'completed' ||
    raw.outcome === 'missed' ||
    raw.outcome === 'declined' ||
    raw.outcome === 'cancelled'
      ? raw.outcome
      : null;
  const startedAt =
    typeof raw.startedAt === 'number' &&
    Number.isFinite(raw.startedAt) &&
    raw.startedAt > 0
      ? Math.round(raw.startedAt)
      : null;
  const durationMs =
    typeof raw.durationMs === 'number' &&
    Number.isFinite(raw.durationMs) &&
    raw.durationMs >= 0
      ? Math.round(raw.durationMs)
      : 0;
  const participants = Array.isArray(raw.participants)
    ? raw.participants.map(sanitizeLabel).filter(Boolean).slice(0, 8)
    : [];
  if (!id || !direction || !outcome || startedAt === null) return null;
  return {
    id,
    participants: participants.length > 0 ? participants : ['Private group'],
    direction,
    outcome,
    startedAt,
    durationMs: outcome === 'completed' ? durationMs : 0,
  };
}

export function pruneCallHistory(
  entries: CallHistoryEntry[],
  now = Date.now(),
): CallHistoryEntry[] {
  const cutoff = now - CALL_HISTORY_RETENTION_MS;
  return entries
    .filter(
      (entry) =>
        Number.isFinite(entry.startedAt) &&
        entry.startedAt >= cutoff &&
        entry.startedAt <= now + 60_000,
    )
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, MAX_CALL_HISTORY_ENTRIES);
}

export function readCallHistory(
  file: string,
  now = Date.now(),
): CallHistoryEntry[] {
  try {
    if (statSync(file).size > MAX_CALL_HISTORY_BYTES) return [];
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    const decoded = parsed
      .map(decodeEntry)
      .filter((entry): entry is CallHistoryEntry => entry !== null);
    return pruneCallHistory(decoded, now);
  } catch {
    return [];
  }
}

export function writeCallHistory(
  file: string,
  entries: CallHistoryEntry[],
  now = Date.now(),
): boolean {
  const pruned = pruneCallHistory(entries, now);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(temp, `${JSON.stringify(pruned)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
    return true;
  } catch {
    try {
      unlinkSync(temp);
    } catch {
      /* Ignore cleanup error. */
    }
    return false;
  }
}

interface ActiveTrackedCall {
  callId: string;
  direction: CallDirection;
  startedAt: number;
  joinedAt: number | null;
  wasJoined: boolean;
  localDeclined: boolean;
  localCancelled: boolean;
  participants: Map<string, string>;
}

export class CallHistoryTracker {
  private active: ActiveTrackedCall | null = null;
  private now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  markDeclined(callId?: string): void {
    if (!this.active) return;
    if (callId && this.active.callId !== callId) return;
    this.active.localDeclined = true;
  }

  markCancelled(callId?: string): void {
    if (!this.active) return;
    if (callId && this.active.callId !== callId) return;
    this.active.localCancelled = true;
  }

  observe(state: CallingState): CallHistoryEntry | null {
    const call = state.call;
    const selfId = state.selfId;
    const own =
      call && selfId ? call.members.find((m) => m.id === selfId) : undefined;
    const participating = Boolean(
      call && own && (own.status === 'invited' || own.status === 'joined'),
    );

    if (!participating || !call || !selfId) {
      return this.finalize();
    }

    let finished: CallHistoryEntry | null = null;
    if (this.active && this.active.callId !== call.id) {
      finished = this.finalize();
    }

    if (!this.active) {
      this.active = {
        callId: call.id,
        direction: call.callerId === selfId ? 'outgoing' : 'incoming',
        startedAt: this.now(),
        joinedAt: null,
        wasJoined: false,
        localDeclined: false,
        localCancelled: false,
        participants: new Map(),
      };
    }

    const directory = new Map(state.members.map((m) => [m.id, m.name]));
    for (const member of call.members) {
      if (member.id === selfId) continue;
      const name = sanitizeLabel(directory.get(member.id) ?? 'Member');
      if (name) this.active.participants.set(member.id, name);
    }
    if (call.callerId !== selfId) {
      const callerName = sanitizeLabel(directory.get(call.callerId) ?? '');
      if (callerName) this.active.participants.set(call.callerId, callerName);
    }

    if (own?.status === 'joined' && !this.active.wasJoined) {
      const hasOtherJoined = call.members.some(
        (m) => m.id !== selfId && m.status === 'joined',
      );
      if (hasOtherJoined || this.active.direction === 'incoming') {
        this.active.wasJoined = true;
        this.active.joinedAt = this.now();
      }
    } else if (
      own?.status === 'joined' &&
      this.active.wasJoined &&
      this.active.joinedAt === null
    ) {
      this.active.joinedAt = this.now();
    }

    return finished;
  }

  flush(): CallHistoryEntry | null {
    return this.finalize();
  }

  private finalize(): CallHistoryEntry | null {
    const current = this.active;
    if (!current) return null;
    this.active = null;
    const endedAt = this.now();
    let outcome: CallOutcome;
    let durationMs = 0;
    if (current.wasJoined) {
      outcome = 'completed';
      durationMs = Math.max(
        0,
        endedAt - (current.joinedAt ?? current.startedAt),
      );
    } else if (current.direction === 'incoming') {
      outcome = current.localDeclined ? 'declined' : 'missed';
    } else {
      outcome = current.localCancelled ? 'cancelled' : 'missed';
    }
    const participants = [...current.participants.values()];
    return {
      id: `${current.callId}-${current.startedAt}`,
      participants: participants.length > 0 ? participants : ['Private group'],
      direction: current.direction,
      outcome,
      startedAt: current.startedAt,
      durationMs,
    };
  }
}
