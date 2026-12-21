export const CALL_PROTOCOL_VERSION = 3;
export const MAX_MESSAGE_BYTES = 65_536;
export const MAX_MEMBERS = 5;
export type Role = 'host' | 'guest';
export type ParticipantId = string;
export interface MediaStatus {
  audio: boolean;
  video: boolean;
  screen?: boolean;
}
export interface Member {
  id: ParticipantId;
  name: string;
  online: boolean;
}
export interface CallMember {
  id: ParticipantId;
  status: 'invited' | 'joined' | 'declined' | 'left' | 'expired';
  invitationId: string | null;
  invitedById: ParticipantId | null;
  expiresAt: number | null;
  operationId: string | null;
  media: MediaStatus;
}
export interface PeerSnapshot {
  id: string;
  a: ParticipantId;
  b: ParticipantId;
  offererId: ParticipantId;
  generation: number;
  phase: 'connecting' | 'connected' | 'reconnecting' | 'failed';
}
export interface CallSnapshot {
  id: string;
  callerId: ParticipantId;
  members: CallMember[];
  pairs: PeerSnapshot[];
}
export interface LegacyInvitation {
  app: 'ZoomTime';
  v: 1;
  role: 'guest';
  endpoint: string;
  token: string;
}
export interface GroupInvitation {
  app: 'ZoomTime';
  v: 2;
  role: 'guest';
  endpoint: string;
  token: string;
  groupId: string;
  hostId: string;
  participantId: string;
}
export type Invitation = LegacyInvitation | GroupInvitation;
export type EndReason =
  | 'hangup'
  | 'cancelled'
  | 'rejected'
  | 'ring-timeout'
  | 'connect-timeout'
  | 'recovery-timeout'
  | 'peer-left'
  | 'pairing-reset'
  | 'sleep'
  | 'failed';
export type ClientMessage =
  | { v: typeof CALL_PROTOCOL_VERSION; type: 'sync' }
  | {
      v: typeof CALL_PROTOCOL_VERSION;
      type: 'request';
      operationId: string;
      targetIds: ParticipantId[];
    }
  | {
      v: typeof CALL_PROTOCOL_VERSION;
      type: 'invite';
      callId: string;
      targetIds: ParticipantId[];
    }
  | {
      v: typeof CALL_PROTOCOL_VERSION;
      type: 'accept';
      callId: string;
      invitationId: string;
      operationId: string;
    }
  | {
      v: typeof CALL_PROTOCOL_VERSION;
      type: 'reject';
      callId: string;
      invitationId: string;
    }
  | {
      v: typeof CALL_PROTOCOL_VERSION;
      type: 'cancel' | 'hangup';
      callId: string;
    }
  | {
      v: typeof CALL_PROTOCOL_VERSION;
      type: 'recover' | 'connected' | 'failed';
      callId: string;
      pairId: string;
      generation: number;
    }
  | ({
      v: typeof CALL_PROTOCOL_VERSION;
      type: 'media';
      callId: string;
    } & MediaStatus)
  | {
      v: typeof CALL_PROTOCOL_VERSION;
      type: 'description';
      callId: string;
      pairId: string;
      generation: number;
      description: RTCSessionDescriptionInit;
    }
  | {
      v: typeof CALL_PROTOCOL_VERSION;
      type: 'ice';
      callId: string;
      pairId: string;
      generation: number;
      candidate: RTCIceCandidateInit | null;
    };
export type PairSignal = Extract<
  ClientMessage,
  { type: 'description' | 'ice' }
>;
export type ServerMessage =
  | {
      v: typeof CALL_PROTOCOL_VERSION;
      type: 'state';
      groupId: string;
      hostId: ParticipantId;
      selfId: ParticipantId;
      members: Member[];
      busy: boolean;
      call: CallSnapshot | null;
    }
  | (PairSignal & { fromId: ParticipantId })
  | {
      v: typeof CALL_PROTOCOL_VERSION;
      type: 'ended';
      callId: string;
      reason: EndReason;
    }
  | {
      v: typeof CALL_PROTOCOL_VERSION;
      type: 'error';
      code: string;
      message: string;
    };

export const identifier = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    value,
  );
export const validToken = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
export const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const keys = (
  value: Record<string, unknown>,
  required: string[],
  optional: string[] = [],
): boolean =>
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every(
    (key) => required.includes(key) || optional.includes(key),
  );
export const validName = (value: unknown): value is string =>
  typeof value === 'string' &&
  value === value.trim().normalize('NFC') &&
  value.length > 0 &&
  value.length <= 40 &&
  !/[\p{Cc}\p{Bidi_Control}]/u.test(value);
export const targetIds = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.length < MAX_MEMBERS &&
  value.every(identifier) &&
  new Set(value).size === value.length;
const textEncoder = new TextEncoder();
const generation = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0;
function serializeBounded(value: unknown): string | null {
  try {
    if (!object(value)) return null;
    const wire = JSON.stringify(value);
    if (wire.length > MAX_MESSAGE_BYTES) return null;
    // Fast path: max UTF-8 expansion is 3 bytes/UTF-16 code unit (surrogate pairs are 4 bytes / 2 units).
    if (wire.length * 3 <= MAX_MESSAGE_BYTES) return wire;
    return textEncoder.encode(wire).length <= MAX_MESSAGE_BYTES ? wire : null;
  } catch {
    return null;
  }
}
export function approvedEndpoint(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 512) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'wss:' ||
      url.port !== '8443' ||
      url.pathname !== '/zoomtime' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/.test(
        url.hostname,
      ) ||
      url.href !== value
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}
export function normalizeEndpointInput(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (trimmed.startsWith('wss://')) return approvedEndpoint(trimmed);
  return approvedEndpoint(
    `wss://${trimmed.replace(/\.$/, '').toLowerCase()}:8443/zoomtime`,
  );
}
export function parseInvitation(value: unknown): Invitation | null {
  if (
    !object(value) ||
    value.app !== 'ZoomTime' ||
    value.role !== 'guest' ||
    !approvedEndpoint(value.endpoint) ||
    !validToken(value.token)
  )
    return null;
  const base = ['app', 'v', 'role', 'endpoint', 'token'];
  if (value.v === 1 && keys(value, base))
    return value as unknown as LegacyInvitation;
  return value.v === 2 &&
    keys(value, [...base, 'groupId', 'hostId', 'participantId']) &&
    identifier(value.groupId) &&
    identifier(value.hostId) &&
    identifier(value.participantId) &&
    value.hostId !== value.participantId
    ? (value as unknown as GroupInvitation)
    : null;
}
function candidate(value: unknown): boolean {
  return (
    value === null ||
    (object(value) &&
      keys(
        value,
        ['candidate'],
        ['sdpMid', 'sdpMLineIndex', 'usernameFragment'],
      ) &&
      typeof value.candidate === 'string' &&
      value.candidate.length <= 4096 &&
      (value.sdpMid === undefined ||
        value.sdpMid === null ||
        (typeof value.sdpMid === 'string' && value.sdpMid.length <= 256)) &&
      (value.sdpMLineIndex === undefined ||
        value.sdpMLineIndex === null ||
        (Number.isSafeInteger(value.sdpMLineIndex) &&
          (value.sdpMLineIndex as number) >= 0 &&
          (value.sdpMLineIndex as number) < 256)) &&
      (value.usernameFragment === undefined ||
        value.usernameFragment === null ||
        (typeof value.usernameFragment === 'string' &&
          value.usernameFragment.length <= 256)))
  );
}
function validateClientMessage(
  value: Record<string, unknown>,
): ClientMessage | null {
  if (value.v !== CALL_PROTOCOL_VERSION) return null;
  const base = ['v', 'type'];
  const valid = (fields: string[], condition = true) =>
    keys(value, [...base, ...fields]) && condition
      ? (value as unknown as ClientMessage)
      : null;
  if (value.type === 'sync') return valid([]);
  if (value.type === 'request')
    return valid(
      ['operationId', 'targetIds'],
      identifier(value.operationId) && targetIds(value.targetIds),
    );
  if (!identifier(value.callId)) return null;
  if (value.type === 'invite')
    return valid(['callId', 'targetIds'], targetIds(value.targetIds));
  if (value.type === 'accept')
    return valid(
      ['callId', 'invitationId', 'operationId'],
      identifier(value.invitationId) && identifier(value.operationId),
    );
  if (value.type === 'reject')
    return valid(['callId', 'invitationId'], identifier(value.invitationId));
  if (value.type === 'cancel' || value.type === 'hangup')
    return valid(['callId']);
  if (value.type === 'media')
    return keys(value, [...base, 'callId', 'audio', 'video'], ['screen']) &&
      validMedia(value)
      ? (value as unknown as ClientMessage)
      : null;
  if (!identifier(value.pairId) || !generation(value.generation)) return null;
  const pair = ['callId', 'pairId', 'generation'];
  if (
    value.type === 'connected' ||
    value.type === 'recover' ||
    value.type === 'failed'
  )
    return valid(pair);
  if (value.type === 'ice')
    return valid([...pair, 'candidate'], candidate(value.candidate));
  if (value.type === 'description')
    return valid(
      [...pair, 'description'],
      object(value.description) &&
        keys(value.description, ['type', 'sdp']) &&
        (value.description.type === 'offer' ||
          value.description.type === 'answer') &&
        typeof value.description.sdp === 'string' &&
        value.description.sdp.length > 0 &&
        value.description.sdp.length <= 60_000,
    );
  return null;
}
export function parseClientMessage(value: unknown): ClientMessage | null {
  if (!object(value)) return null;
  const valid = validateClientMessage(value);
  return valid && serializeBounded(value) !== null ? valid : null;
}
export function encodeClientMessage(value: unknown): string | null {
  if (!object(value) || !validateClientMessage(value)) return null;
  return serializeBounded(value);
}
function validMedia(value: Record<string, unknown>): boolean {
  return (
    typeof value.audio === 'boolean' &&
    typeof value.video === 'boolean' &&
    (!Object.hasOwn(value, 'screen') || typeof value.screen === 'boolean')
  );
}
// Caller and inviter IDs are historical; revocation removes directory access, not call history.
export function validCall(
  value: unknown,
  directory: Member[],
): value is CallSnapshot {
  if (
    !object(value) ||
    !keys(value, ['id', 'callerId', 'members', 'pairs']) ||
    !identifier(value.id) ||
    !identifier(value.callerId) ||
    !Array.isArray(value.members) ||
    value.members.length < 1 ||
    value.members.length > MAX_MEMBERS ||
    !Array.isArray(value.pairs) ||
    value.pairs.length > 10
  )
    return false;
  const ids = new Set(directory.map((m) => m.id)),
    memberIds = new Set<string>();
  for (const member of value.members) {
    if (
      !object(member) ||
      !keys(member, [
        'id',
        'status',
        'invitationId',
        'invitedById',
        'expiresAt',
        'operationId',
        'media',
      ]) ||
      !identifier(member.id) ||
      !ids.has(member.id) ||
      memberIds.has(member.id) ||
      !['invited', 'joined', 'declined', 'left', 'expired'].includes(
        String(member.status),
      ) ||
      !(member.invitationId === null || identifier(member.invitationId)) ||
      !(member.invitedById === null || identifier(member.invitedById)) ||
      !(member.operationId === null || identifier(member.operationId)) ||
      !(
        member.expiresAt === null ||
        (Number.isSafeInteger(member.expiresAt) &&
          (member.expiresAt as number) >= 0)
      ) ||
      !object(member.media) ||
      !keys(member.media, ['audio', 'video'], ['screen']) ||
      !validMedia(member.media) ||
      (member.status === 'invited' &&
        (!identifier(member.invitationId) ||
          !identifier(member.invitedById) ||
          member.expiresAt === null)) ||
      (member.status === 'joined' && !identifier(member.operationId))
    )
      return false;
    memberIds.add(member.id);
  }
  const pairIds = new Set(),
    endpoints = new Set();
  for (const pair of value.pairs) {
    if (
      !object(pair) ||
      !keys(pair, ['id', 'a', 'b', 'offererId', 'generation', 'phase']) ||
      !identifier(pair.id) ||
      !identifier(pair.a) ||
      !identifier(pair.b) ||
      pair.a >= pair.b ||
      pair.offererId !== pair.a ||
      !generation(pair.generation) ||
      !['connecting', 'connected', 'reconnecting', 'failed'].includes(
        String(pair.phase),
      ) ||
      pairIds.has(pair.id) ||
      endpoints.has(`${pair.a}:${pair.b}`) ||
      !value.members.some((m) => m.id === pair.a && m.status === 'joined') ||
      !value.members.some((m) => m.id === pair.b && m.status === 'joined')
    )
      return false;
    pairIds.add(pair.id);
    endpoints.add(`${pair.a}:${pair.b}`);
  }
  return true;
}
export function parseServerMessage(value: unknown): ServerMessage | null {
  if (serializeBounded(value) === null) return null;
  const record = value as Record<string, unknown>;
  if (record.v !== CALL_PROTOCOL_VERSION) return null;
  if (record.type === 'description' || record.type === 'ice') {
    const { fromId, ...signal } = record;
    return identifier(fromId) && validateClientMessage(signal)
      ? (record as unknown as ServerMessage)
      : null;
  }
  if (record.type === 'error')
    return keys(record, ['v', 'type', 'code', 'message']) &&
      typeof record.code === 'string' &&
      record.code.length <= 64 &&
      typeof record.message === 'string' &&
      record.message.length <= 240
      ? (record as unknown as ServerMessage)
      : null;
  if (record.type === 'ended')
    return keys(record, ['v', 'type', 'callId', 'reason']) &&
      identifier(record.callId) &&
      [
        'hangup',
        'cancelled',
        'rejected',
        'ring-timeout',
        'connect-timeout',
        'recovery-timeout',
        'peer-left',
        'pairing-reset',
        'sleep',
        'failed',
      ].includes(String(record.reason))
      ? (record as unknown as ServerMessage)
      : null;
  if (
    record.type !== 'state' ||
    !keys(record, [
      'v',
      'type',
      'groupId',
      'hostId',
      'selfId',
      'members',
      'busy',
      'call',
    ]) ||
    !identifier(record.groupId) ||
    !identifier(record.hostId) ||
    !identifier(record.selfId) ||
    typeof record.busy !== 'boolean' ||
    !Array.isArray(record.members) ||
    record.members.length < 1 ||
    record.members.length > MAX_MEMBERS
  )
    return null;
  const ids = new Set(),
    names = new Set();
  for (const member of record.members) {
    if (
      !object(member) ||
      !keys(member, ['id', 'name', 'online']) ||
      !identifier(member.id) ||
      !validName(member.name) ||
      typeof member.online !== 'boolean' ||
      ids.has(member.id) ||
      names.has(member.name.toLowerCase())
    )
      return null;
    ids.add(member.id);
    names.add(member.name.toLowerCase());
  }
  if (
    !ids.has(record.hostId) ||
    !ids.has(record.selfId) ||
    (record.call !== null &&
      (!record.busy ||
        !validCall(record.call, record.members as Member[]) ||
        !record.call.members.some(
          (m) =>
            m.id === record.selfId &&
            (m.status === 'invited' || m.status === 'joined'),
        )))
  )
    return null;
  return record as unknown as ServerMessage;
}
