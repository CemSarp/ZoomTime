import type { CallSnapshot, Member, Role, ServerMessage } from './protocol.ts';
export interface NetworkStatus {
  state: 'connecting' | 'online' | 'offline' | 'error';
  message: string;
}
export interface CallingState {
  role: Role | null;
  endpoint: string | null;
  selfId: string | null;
  hostId: string | null;
  groupId: string | null;
  members: Member[];
  busy: boolean;
  network: NetworkStatus;
  call: CallSnapshot | null;
  error: string | null;
}
export const emptyCallingState = (): CallingState => ({
  role: null,
  endpoint: null,
  selfId: null,
  hostId: null,
  groupId: null,
  members: [],
  busy: false,
  network: { state: 'offline', message: 'Pair your private group to begin.' },
  call: null,
  error: null,
});
export type CallingEvent =
  | { type: 'state'; state: CallingState }
  | { type: 'signal'; message: ServerMessage }
  | { type: 'stop'; reason: string }
  | { type: 'check-stop'; reason: string };
export type StartCall =
  | { action: 'call'; targetIds: string[] }
  | { action: 'accept'; callId: string; invitationId: string };
export type NetworkBackendStatus =
  | 'disabled'
  | 'starting'
  | 'needs-login'
  | 'running'
  | 'stopped'
  | 'error';
export interface NetworkBackendState {
  mode: 'embedded' | 'system';
  status: NetworkBackendStatus;
  dnsName: string | null;
  certAvailable: boolean;
  hasAuthUrl: boolean;
  hostListening: boolean;
  message: string;
}
export interface LoopbackIceConfig {
  mode: 'embedded' | 'system';
  turn?: {
    url: string;
    username: string;
    credential: string;
  };
}
export function validLoopbackTurnUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^turn:127\.0\.0\.1:(\d{1,5})\?transport=udp$/.exec(value);
  if (!match) return false;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}
export type CaptureAction =
  | (StartCall & { operationId: string })
  | { action: 'camera' | 'devices' | 'screen'; callId: string };
