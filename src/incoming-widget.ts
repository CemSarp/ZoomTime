import stylesheet from './incoming-widget.css';

const link = document.createElement('link');
link.rel = 'stylesheet';
link.href = stylesheet;
document.head.append(link);

const avatar = document.getElementById('avatar')!;
const caller = document.getElementById('caller')!;
const subtitle = document.getElementById('subtitle')!;
const mute = document.getElementById('mute') as HTMLButtonElement;
const muteSlash = document.getElementById('mute-slash')!;

window.incomingCall.onData((data) => {
  document.body.dataset.notched = String(data.notched);
  document.documentElement.style.setProperty('--notch-h', `${Math.max(0, data.notchHeight ?? (data.notched ? 38 : 0))}px`);
  caller.textContent = data.callerName;
  subtitle.textContent = data.subtitle;
  const trimmed = data.callerName.trim();
  avatar.textContent = trimmed ? trimmed[0].toUpperCase() : '?';
  avatar.dataset.tone = String(Math.abs(data.tone) % 5);
  mute.setAttribute('aria-pressed', String(data.muted));
  mute.setAttribute(
    'aria-label',
    data.muted ? 'Unmute ringtone' : 'Mute ringtone',
  );
  mute.title = data.muted ? 'Unmute ringtone' : 'Mute ringtone';
  muteSlash.toggleAttribute('hidden', !data.muted);
});

document.getElementById('accept')!.addEventListener('click', () => {
  void window.incomingCall.accept(false);
});
document.getElementById('audio')!.addEventListener('click', () => {
  void window.incomingCall.accept(true);
});
document.getElementById('decline')!.addEventListener('click', () => {
  void window.incomingCall.decline();
});
mute.addEventListener('click', () => {
  void window.incomingCall.toggleMute();
});
avatar.addEventListener('click', () => {
  void window.incomingCall.openWindow();
});
document.querySelector('.meta')!.addEventListener('click', () => {
  void window.incomingCall.openWindow();
});
