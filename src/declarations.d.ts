declare module '*.css' {
  const url: string;
  export default url;
}
declare module '*.worklet.js' {
  const url: string;
  export default url;
}
declare const MAIN_WINDOW_WEBPACK_ENTRY: string;
declare const MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY: string;
declare const INCOMING_WIDGET_WEBPACK_ENTRY: string;
declare const INCOMING_WIDGET_PRELOAD_WEBPACK_ENTRY: string;
interface Window {
  zoomtime: import('./bridge.ts').ZoomTimeBridge;
  incomingCall: import('./incoming-preload.ts').IncomingWidgetBridge;
}
