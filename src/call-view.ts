import type { CallSnapshot, Member } from './protocol.ts';
import type { MediaState } from './media-call.ts';
import type { MediaPeerState } from './media-peer.ts';
function setText(node: Element, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}
function setAttr(node: Element, name: string, value: string): void {
  if (node.getAttribute?.(name) !== value) node.setAttribute(name, value);
}
export class ActiveSpeaker {
  private active: string | null = null;
  private candidate: string | null = null;
  private samples = 0;
  private sampledAt = -Infinity;
  private voicedAt = 0;
  sample(peers: Record<string, MediaPeerState>, now: number): string | null {
    const eligible = (p: MediaPeerState | undefined) =>
      p?.connection === 'connected' && !p.stale && p.audioLevel !== null;
    if (this.active && !eligible(peers[this.active])) this.active = null;
    if (now - this.sampledAt < 400) return this.active;
    this.sampledAt = now;
    let winner: string | null = null,
      level = 0.02;
    for (const [id, peer] of Object.entries(peers))
      if (eligible(peer) && peer.audioLevel! > level) {
        winner = id;
        level = peer.audioLevel!;
      }
    if (winner && winner === this.candidate) this.samples++;
    else {
      this.candidate = winner;
      this.samples = winner ? 1 : 0;
    }
    if (winner && this.samples >= 2) {
      this.active = winner;
      this.voicedAt = now;
    } else if (this.active && peers[this.active].audioLevel! > 0.02)
      this.voicedAt = now;
    if (this.active && now - this.voicedAt >= 1000) this.active = null;
    return this.active;
  }
}
interface Tile {
  root: HTMLElement;
  video: HTMLVideoElement;
  screen?: HTMLVideoElement;
  name: HTMLElement;
  status: HTMLElement;
  pin: HTMLButtonElement;
  labelName: string;
  level: number;
  volumeRow: HTMLElement;
  volumeInput: HTMLInputElement;
  volumeValue: HTMLElement;
}
export class GroupVideoView {
  private outputVolume = 100;
  private volumeControls?: HTMLElement;
  private root: HTMLElement;
  private select: HTMLSelectElement;
  private tiles = new Map<string, Tile>();
  private pinned: string | null = null;
  private speaker = new ActiveSpeaker();
  private optionKey = '';
  private changed: () => void;
  constructor(
    root: HTMLElement,
    select: HTMLSelectElement,
    changed: () => void,
    volumeControls?: HTMLElement,
  ) {
    this.root = root;
    this.select = select;
    this.changed = changed;
    this.volumeControls = volumeControls;
    select.addEventListener('change', () => this.pin(select.value || null));
  }
  remote(id: string): HTMLVideoElement {
    let tile = this.tiles.get(id);
    if (tile) return tile.video;
    const root = document.createElement('article'),
      video = document.createElement('video'),
      name = document.createElement('span'),
      status = document.createElement('p'),
      pin = document.createElement('button');
    root.className = 'video-tile';
    root.dataset.participantId = id;
    video.className = 'participant-camera';
    video.autoplay = true;
    video.playsInline = true;
    video.disablePictureInPicture = true;
    video.muted = false;
    video.addEventListener('loadeddata', this.changed);
    name.className = 'participant-name';
    status.className = 'tile-status';
    pin.type = 'button';
    pin.className = 'pin-person';
    pin.textContent = 'Pin';
    pin.addEventListener('click', () =>
      this.pin(this.pinned === id ? null : id),
    );
    const volumeRow = document.createElement('label'),
      volumeName = document.createElement('span'),
      volumeInput = document.createElement('input'),
      volumeValue = document.createElement('output');
    volumeRow.className = 'participant-volume';
    volumeName.textContent = 'Participant';
    volumeInput.type = 'range';
    volumeInput.min = '0';
    volumeInput.max = '100';
    volumeInput.step = '1';
    volumeInput.value = '100';
    volumeInput.setAttribute('aria-label', 'Participant volume');
    volumeValue.textContent = '100%';
    volumeInput.addEventListener('input', () =>
      this.setParticipantVolume(id, Number(volumeInput.value)),
    );
    volumeRow.append(volumeName, volumeInput, volumeValue);
    this.volumeControls?.append(volumeRow);
    video.volume = this.outputVolume / 100;
    root.append(video, status, name, pin);
    this.root.append(root);
    tile = {
      root,
      video,
      name,
      status,
      pin,
      labelName: 'Participant',
      level: 100,
      volumeRow,
      volumeInput,
      volumeValue,
    };
    this.tiles.set(id, tile);
    this.layout();
    return video;
  }
  remoteScreen(id: string): HTMLVideoElement {
    this.remote(id);
    const tile = this.tiles.get(id)!;
    if (tile.screen) return tile.screen;
    const screen = document.createElement('video');
    screen.className = 'participant-screen';
    screen.autoplay = true;
    screen.playsInline = true;
    screen.disablePictureInPicture = true;
    screen.muted = true;
    screen.hidden = true;
    screen.addEventListener('loadeddata', this.changed);
    tile.root.append(screen);
    tile.screen = screen;
    return screen;
  }
  remove(id: string): void {
    const tile = this.tiles.get(id);
    if (tile) {
      tile.video.removeEventListener('loadeddata', this.changed);
      tile.video.pause?.();
      tile.video.srcObject = null;
      if (tile.screen) {
        tile.screen.removeEventListener('loadeddata', this.changed);
        tile.screen.pause?.();
        tile.screen.srcObject = null;
      }
      tile.volumeRow.remove();
      tile.root.remove();
    }
    this.tiles.delete(id);
    if (this.pinned === id) this.pinned = null;
    this.layout();
  }
  private validVolume(value: number): void {
    if (!Number.isFinite(value) || value < 0 || value > 100)
      throw new Error('Volume must be between 0 and 100.');
  }
  setOutputVolume(value: number): void {
    this.validVolume(value);
    this.outputVolume = value;
    for (const tile of this.tiles.values())
      tile.video.volume = (value * tile.level) / 10000;
  }
  setParticipantVolume(id: string, value: number): void {
    this.validVolume(value);
    const tile = this.tiles.get(id);
    if (!tile) return;
    tile.level = value;
    tile.video.volume = (this.outputVolume * value) / 10000;
    tile.volumeInput.value = String(value);
    tile.volumeValue.textContent = `${value}%`;
  }
  pin(id: string | null): void {
    this.pinned = id && this.tiles.has(id) ? id : null;
    this.layout();
  }
  private layout(): void {
    this.root.dataset.count = String(this.tiles.size);
    this.root.dataset.pinned = String(!!this.pinned);
    this.select.value = this.pinned ?? '';
    for (const [id, tile] of this.tiles) {
      const focused = this.pinned === id,
        hidden = !!this.pinned && !focused;
      tile.root.dataset.pinned = String(focused);
      tile.root.inert = hidden;
      tile.root.setAttribute('aria-hidden', String(hidden));
      tile.pin.setAttribute('aria-pressed', String(focused));
      setAttr(
        tile.pin,
        'aria-label',
        focused ? 'Return to the grid' : `Pin ${tile.labelName}`,
      );
      tile.pin.textContent = focused ? 'Grid' : 'Pin';
      tile.pin.hidden = this.tiles.size < 2;
    }
  }
  render(
    members: Member[],
    call: CallSnapshot | null,
    state: MediaState,
  ): void {
    const levels: Record<string, MediaPeerState> = {};
    const names = new Map<string, string>();
    for (const member of members) names.set(member.id, member.name);
    for (const [id, tile] of this.tiles) {
      const membership = call?.members.find((m) => m.id === id),
        peer = state.peers[id];
      const name = names.get(id) ?? 'Participant';
      tile.labelName = name;
      const sharing = !!(
        membership?.media.screen && peer?.connection === 'connected'
      );
      const screenReady = !!(
        sharing &&
        !peer?.stale &&
        tile.screen &&
        tile.screen.readyState >= 2
      );
      if (tile.screen) {
        if (tile.screen.hidden === screenReady)
          tile.screen.hidden = !screenReady;
        if (!sharing) tile.screen.pause?.();
        else if (tile.screen.paused) void tile.screen.play?.().catch(() => {});
        setAttr(tile.screen, 'aria-label', `${name}’s shared screen`);
      }
      const sharingState = String(screenReady);
      if (tile.root.dataset.sharing !== sharingState)
        tile.root.dataset.sharing = sharingState;
      setText(tile.volumeRow.children[0], name);
      setAttr(tile.volumeInput, 'aria-label', `${name} volume`);
      setText(
        tile.name,
        `${name}${sharing ? ' · Screen' : ''}${membership?.media.audio ? '' : ' · muted'}`,
      );
      setAttr(tile.video, 'aria-label', `${name} video`);
      setAttr(
        tile.pin,
        'aria-label',
        this.pinned === id ? 'Return to the grid' : `Pin ${name}`,
      );
      const visible = !!(
        peer?.connection === 'connected' &&
        !peer.stale &&
        membership?.media.video &&
        tile.video.readyState >= 2
      );
      const liveStr = String(visible);
      if (tile.root.dataset.live !== liveStr) tile.root.dataset.live = liveStr;
      if (tile.status.hidden !== (visible || screenReady))
        tile.status.hidden = visible || screenReady;
      setText(
        tile.status,
        peer?.connection === 'failed'
          ? 'Connection failed'
          : peer?.stale
            ? 'Video interrupted'
            : peer?.connection !== 'connected'
              ? 'Connecting…'
              : sharing
                ? 'Waiting for shared screen…'
                : !membership?.media.video
                  ? 'Camera off'
                  : 'Waiting for video…',
      );
      if (peer && membership?.status === 'joined' && membership.media.audio)
        levels[id] = peer;
    }
    const active = this.speaker.sample(levels, Date.now());
    let key = '';
    for (const [id, tile] of this.tiles) {
      const speaking = id === active,
        speakingStr = String(speaking),
        name = names.get(id);
      if (tile.root.dataset.speaking !== speakingStr)
        tile.root.dataset.speaking = speakingStr;
      setAttr(
        tile.root,
        'aria-label',
        `${name ?? 'Participant'}${speaking ? ' speaking' : ''}`,
      );
      key += `${id}\0${name ?? ''}\n`;
    }
    if (key !== this.optionKey) {
      this.optionKey = key;
      const all = document.createElement('option');
      all.value = '';
      all.textContent = 'Show everyone';
      const options = [...this.tiles.keys()].map((id) => {
        const option = document.createElement('option');
        option.value = id;
        option.textContent = `Pin ${names.get(id) ?? 'participant'}`;
        return option;
      });
      this.select.replaceChildren(all, ...options);
      this.select.value = this.pinned ?? '';
    }
    const shouldDisable = this.tiles.size < 2;
    if (this.select.disabled !== shouldDisable)
      this.select.disabled = shouldDisable;
  }
}
