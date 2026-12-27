import { h, options, render } from 'preact';
import stylesheet from './index.css';
import pcmWorkletUrl from './pcm-worklet.worklet.js';
import { setPcmWorkletUrl } from './screen-audio.ts';
import { App } from './ui/App.tsx';
import { bootRenderer } from './ui/store.ts';

setPcmWorkletUrl(pcmWorkletUrl);
options.debounceRendering = (cb) => cb();

const link = document.createElement('link');
link.rel = 'stylesheet';
link.href = stylesheet;
document.head.append(link);

render(h(App, null), document.getElementById('app')!);
bootRenderer();
