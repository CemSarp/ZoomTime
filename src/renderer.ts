import { h, options, render } from 'preact';
import stylesheet from './index.css';
import { App } from './ui/App.tsx';
import { bootRenderer } from './ui/store.ts';

options.debounceRendering = (cb) => cb();

const link = document.createElement('link');
link.rel = 'stylesheet';
link.href = stylesheet;
document.head.append(link);

render(h(App, null), document.getElementById('app')!);
bootRenderer();
