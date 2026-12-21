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
  | { v: typeof CALL_PROTOCOL_VERSION; type: 'request'; operationId: string; targetIds: ParticipantId[] }
  | { v: typeof CALL_PROTOCOL_VERSION; type: 'invite'; callId: string; targetIds: ParticipantId[] }
  | { v: typeof CALL_PROTOCOL_VERSION; type: 'accept'; callId: string; invitationId: string; operationId: string }
  | { v: typeof CALL_PROTOCOL_VERSION; type: 'reject'; callId: string; invitationId: string }
  | { v: typeof CALL_PROTOCOL_VERSION; type: 'cancel' | 'hangup'; callId: string }
  | { v: typeof CALL_PROTOCOL_VERSION; type: 'recover' | 'connected' | 'failed'; callId: string; pairId: string; generation: number }
  | ({ v: typeof CALL_PROTOCOL_VERSION; type: 'media'; callId: string } & MediaStatus)
  | { v: typeof CALL_PROTOCOL_VERSION; type: 'description'; callId: string; pairId: string; generation: number; description: RTCSessionDescriptionInit }
  | { v: typeof CALL_PROTOCOL_VERSION; type: 'ice'; callId: string; pairId: string; generation: number; candidate: RTCIceCandidateInit | null };
export type PairSignal = Extract<ClientMessage, { type: 'description' | 'ice' }>;
export type ServerMessage =
  | { v: typeof CALL_PROTOCOL_VERSION; type: 'state'; groupId: string; hostId: ParticipantId; selfId: ParticipantId; members: Member[]; busy: boolean; call: CallSnapshot | null }
  | (PairSignal & { fromId: ParticipantId })
  | { v: typeof CALL_PROTOCOL_VERSION; type: 'ended'; callId: string; reason: EndReason }
  | { v: typeof CALL_PROTOCOL_VERSION; type: 'error'; code: string; message: string };

type Check = (value: unknown) => boolean;
export const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
export const keys = (
  v: Record<string, unknown>,
  required: string[],
  optional: string[] = [],
): boolean =>
  required.every((k) => Object.hasOwn(v, k)) &&
  Object.keys(v).every((k) => required.includes(k) || optional.includes(k));
const shape = (
  v: unknown,
  req: Record<string, Check>,
  opt: Record<string, Check> = {},
): boolean =>
  object(v) &&
  keys(v, Object.keys(req), Object.keys(opt)) &&
  Object.entries(req).every(([k, check]) => check(v[k])) &&
  Object.entries(opt).every(([k, check]) => !Object.hasOwn(v, k) || check(v[k]));
const str = (max: number, min = 0): Check => (v) =>
  typeof v === 'string' && v.length >= min && v.length <= max;
const bool: Check = (v) => typeof v === 'boolean';
const nullable = (check: Check): Check => (v) => v === null || check(v);
const optNullable = (check: Check): Check => (v) => v === undefined || v === null || check(v);
const oneOf = (values: readonly string[]): Check => (v) =>
  typeof v === 'string' && values.includes(v);

export const identifier = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
export const validToken = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(v);
export const validName = (v: unknown): v is string =>
  typeof v === 'string' &&
  v === v.trim().normalize('NFC') &&
  v.length > 0 &&
  v.length <= 40 &&
  !/[\p{Cc}\p{Bidi_Control}]/u.test(v);
export const targetIds = (v: unknown): v is string[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.length < MAX_MEMBERS &&
  v.every(identifier) &&
  new Set(v).size === v.length;
const generation: Check = (v) => Number.isSafeInteger(v) && (v as number) > 0;
const nonNegInt: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 0;

const textEncoder = new TextEncoder();
function serializeBounded(value: unknown): string | null {
  try {
    if (!object(value)) return null;
    const wire = JSON.stringify(value);
    if (wire.length > MAX_MESSAGE_BYTES) return null;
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
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/.test(url.hostname) ||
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
  return trimmed.startsWith('wss://')
    ? approvedEndpoint(trimmed)
    : approvedEndpoint(`wss://${trimmed.replace(/\.$/, '').toLowerCase()}:8443/zoomtime`);
}

export function parseInvitation(value: unknown): Invitation | null {
  const base = {
    app: (v: unknown) => v === 'ZoomTime',
    role: (v: unknown) => v === 'guest',
    endpoint: (v: unknown) => !!approvedEndpoint(v),
    token: validToken,
  };
  if (shape(value, { ...base, v: (v) => v === 1 }))
    return value as unknown as LegacyInvitation;
  if (
    shape(value, {
      ...base,
      v: (v) => v === 2,
      groupId: identifier,
      hostId: identifier,
      participantId: identifier,
    }) &&
    (value as Record<string, unknown>).hostId !==
      (value as Record<string, unknown>).participantId
  )
    return value as unknown as GroupInvitation;
  return null;
}

const isCandidate: Check = nullable((v) =>
  shape(
    v,
    { candidate: str(4096) },
    {
      sdpMid: optNullable(str(256)),
      sdpMLineIndex: optNullable((n) => nonNegInt(n) && (n as number) < 256),
      usernameFragment: optNullable(str(256)),
    },
  ),
);

const isDescription: Check = (v) =>
  shape(v, { type: oneOf(['offer', 'answer']), sdp: str(60_000, 1) });

const isMedia: Check = (v) => shape(v, { audio: bool, video: bool }, { screen: bool });

const PAIR_FIELDS = { callId: identifier, pairId: identifier, generation };
const CLIENT_SHAPES: Record<string, [Record<string, Check>, Record<string, Check>?]> = {
  sync: [{}],
  request: [{ operationId: identifier, targetIds }],
  invite: [{ callId: identifier, targetIds }],
  accept: [{ callId: identifier, invitationId: identifier, operationId: identifier }],
  reject: [{ callId: identifier, invitationId: identifier }],
  cancel: [{ callId: identifier }],
  hangup: [{ callId: identifier }],
  media: [{ callId: identifier, audio: bool, video: bool }, { screen: bool }],
  connected: [PAIR_FIELDS],
  recover: [PAIR_FIELDS],
  failed: [PAIR_FIELDS],
  ice: [{ ...PAIR_FIELDS, candidate: isCandidate }],
  description: [{ ...PAIR_FIELDS, description: isDescription }],
};

function validateClientMessage(value: Record<string, unknown>): ClientMessage | null {
  if (value.v !== CALL_PROTOCOL_VERSION || typeof value.type !== 'string')
    return null;
  const spec = CLIENT_SHAPES[value.type];
  if (!spec) return null;
  return shape(value, { v: () => true, type: () => true, ...spec[0] }, spec[1])
    ? (value as unknown as ClientMessage)
    : null;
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

const MEMBER_STATUSES = ['invited', 'joined', 'declined', 'left', 'expired'] as const;
const PAIR_PHASES = ['connecting', 'connected', 'reconnecting', 'failed'] as const;
const END_REASONS = [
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
] as const;

export function validCall(value: unknown, directory: Member[]): value is CallSnapshot {
  if (
    !shape(value, {
      id: identifier,
      callerId: identifier,
      members: (v) => Array.isArray(v) && v.length >= 1 && v.length <= MAX_MEMBERS,
      pairs: (v) => Array.isArray(v) && v.length <= 10,
    })
  )
    return false;
  const snap = value as CallSnapshot;
  const dirIds = new Set(directory.map((m) => m.id)),
    memberIds = new Set<string>(),
    joinedIds = new Set<string>();
  for (const m of snap.members) {
    if (
      !shape(m, {
        id: (id) => identifier(id) && dirIds.has(id) && !memberIds.has(id),
        status: oneOf(MEMBER_STATUSES),
        invitationId: nullable(identifier),
        invitedById: nullable(identifier),
        expiresAt: nullable(nonNegInt),
        operationId: nullable(identifier),
        media: isMedia,
      }) ||
      (m.status === 'invited' &&
        (!identifier(m.invitationId) || !identifier(m.invitedById) || m.expiresAt === null)) ||
      (m.status === 'joined' && !identifier(m.operationId))
    )
      return false;
    memberIds.add(m.id);
    if (m.status === 'joined') joinedIds.add(m.id);
  }
  const pairIds = new Set<string>(),
    endpoints = new Set<string>();
  for (const p of snap.pairs) {
    const key = `${p.a}:${p.b}`;
    if (
      !shape(p, {
        id: (id) => identifier(id) && !pairIds.has(id),
        a: (id) => identifier(id) && joinedIds.has(id),
        b: (id) => identifier(id) && joinedIds.has(id),
        offererId: identifier,
        generation,
        phase: oneOf(PAIR_PHASES),
      }) ||
      p.a >= p.b ||
      p.offererId !== p.a ||
      endpoints.has(key)
    )
      return false;
    pairIds.add(p.id);
    endpoints.add(key);
  }
  return true;
}

export function parseServerMessage(value: unknown): ServerMessage | null {
  if (serializeBounded(value) === null) return null;
  const r = value as Record<string, unknown>;
  if (r.v !== CALL_PROTOCOL_VERSION) return null;
  if (r.type === 'description' || r.type === 'ice') {
    const { fromId, ...signal } = r;
    return identifier(fromId) && validateClientMessage(signal)
      ? (r as unknown as ServerMessage)
      : null;
  }
  if (r.type === 'error')
    return shape(r, { v: () => true, type: () => true, code: str(64), message: str(240) })
      ? (r as unknown as ServerMessage)
      : null;
  if (r.type === 'ended')
    return shape(r, { v: () => true, type: () => true, callId: identifier, reason: oneOf(END_REASONS) })
      ? (r as unknown as ServerMessage)
      : null;
  if (
    r.type !== 'state' ||
    !shape(r, {
      v: () => true,
      type: () => true,
      groupId: identifier,
      hostId: identifier,
      selfId: identifier,
      busy: bool,
      members: (v) => Array.isArray(v) && v.length >= 1 && v.length <= MAX_MEMBERS,
      call: () => true,
    })
  )
    return null;
  const ids = new Set<string>(),
    names = new Set<string>();
  for (const m of r.members as unknown[]) {
    if (
      !shape(m, {
        id: (id) => identifier(id) && !ids.has(id),
        name: (n) => validName(n) && !names.has(n.toLowerCase()),
        online: bool,
      })
    )
      return null;
    ids.add((m as Member).id);
    names.add((m as Member).name.toLowerCase());
  }
  if (
    !ids.has(r.hostId as string) ||
    !ids.has(r.selfId as string) ||
    (r.call !== null &&
      (!r.busy ||
        !validCall(r.call, r.members as Member[]) ||
        !(r.call as CallSnapshot).members.some(
          (m) => m.id === r.selfId && (m.status === 'invited' || m.status === 'joined'),
        )))
  )
    return null;
  return r as unknown as ServerMessage;
}
