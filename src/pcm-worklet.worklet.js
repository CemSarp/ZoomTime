// Static CSP-compliant AudioWorkletProcessor served from zoomtime://app/main_window/pcm-worklet.js.
// Implements a fixed-capacity stereo ring buffer with automatic lip-sync drift clamping (<=180 ms)
// and 64-sample smooth fade-in/out on underrun so silence-gate transitions never click or pop.
if (typeof AudioWorkletProcessor !== 'undefined') {
  class ZoomTimePcmWorklet extends AudioWorkletProcessor {
    constructor() {
      super();
      this.capacity = 16384; // ~341 ms @ 48 kHz
      this.left = new Float32Array(this.capacity);
      this.right = new Float32Array(this.capacity);
      this.readPos = 0;
      this.writePos = 0;
      this.playing = false;
      this.gain = 0;
      this.port.onmessage = (event) => {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === 'reset') {
          this.readPos = 0;
          this.writePos = 0;
          this.playing = false;
          this.gain = 0;
          return;
        }
        const samples = msg.samples;
        const channels = msg.channels === 1 ? 1 : 2;
        if (!(samples instanceof Float32Array) || samples.length === 0) return;
        const frames = Math.floor(samples.length / channels);
        if (frames <= 0) return;

        // Clamp latency if main thread / IPC stalled so lip-sync stays within 180 ms.
        const maxQueued = 8640; // ~180 ms @ 48 kHz
        if (this.writePos - this.readPos + frames > maxQueued) {
          this.readPos = Math.max(0, this.writePos - 2400); // snap to ~50 ms
        }
        const free = this.capacity - (this.writePos - this.readPos);
        const count = Math.min(frames, free);
        const cap = this.capacity;
        let wp = this.writePos;
        if (channels === 1) {
          for (let i = 0; i < count; i++) {
            const s = samples[i];
            const idx = wp % cap;
            this.left[idx] = s;
            this.right[idx] = s;
            wp++;
          }
        } else {
          for (let i = 0, j = 0; i < count; i++, j += 2) {
            const idx = wp % cap;
            this.left[idx] = samples[j];
            this.right[idx] = samples[j + 1];
            wp++;
          }
        }
        this.writePos = wp;
        // Start playback once at least 1920 frames (~40 ms) are buffered for jitter absorption.
        if (!this.playing && this.writePos - this.readPos >= 1920) {
          this.playing = true;
        }
      };
    }

    process(_inputs, outputs) {
      const output = outputs[0];
      if (!output || output.length === 0) return true;
      const outL = output[0];
      const outR = output.length > 1 ? output[1] : null;
      const len = outL.length;
      const cap = this.capacity;

      if (!this.playing) {
        outL.fill(0);
        if (outR) outR.fill(0);
        return true;
      }

      const available = this.writePos - this.readPos;
      if (available <= 0) {
        this.playing = false;
        this.gain = 0;
        outL.fill(0);
        if (outR) outR.fill(0);
        return true;
      }

      const toRead = Math.min(len, available);
      const underrunning = toRead < len;
      let rp = this.readPos;
      let g = this.gain;
      const fadeStep = 1 / 64;

      for (let i = 0; i < toRead; i++) {
        const idx = rp % cap;
        if (underrunning && toRead - i <= 64) {
          g = Math.max(0, g - fadeStep);
        } else if (g < 1) {
          g = Math.min(1, g + fadeStep);
        }
        outL[i] = this.left[idx] * g;
        if (outR) outR[i] = this.right[idx] * g;
        rp++;
      }
      this.readPos = rp;
      this.gain = g;

      if (toRead < len) {
        for (let i = toRead; i < len; i++) {
          outL[i] = 0;
          if (outR) outR[i] = 0;
        }
        this.playing = false;
        this.gain = 0;
      }
      return true;
    }
  }
  registerProcessor('zoomtime-pcm-player', ZoomTimePcmWorklet);
}
