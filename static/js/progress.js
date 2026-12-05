// The generation progress bar. The server folds ComfyUI's WebSocket feed into the
// {type:"tick"} SSE event (comfy_progress.py). Both the main generation bubble and each
// server-run shot carry a .progress-bar-wrap and a .progress-caption.

import { progressPercent, progressCaption } from './utils.js';

// Switch a bar out of its indeterminate marquee and set it to a real width.
// .determinate is what kills the CSS animation. A run whose ComfyUI feed never
// connected sends bare ticks with no percentage, so the marquee simply stays.
export function applyProgressTick(barWrap, captionEl, msg) {
  const pct = progressPercent(msg);
  if (barWrap && pct !== null) {
    const bar = barWrap.querySelector('.progress-bar');
    barWrap.classList.add('determinate');
    if (bar) bar.style.width = pct + '%';
  }
  if (captionEl) {
    const caption = progressCaption(msg);
    if (caption) captionEl.textContent = caption;
  }
}

// Back to the marquee: used when a shot is about to be re-run, where leaving the
// bar parked at the failed attempt's percentage would be a lie.
export function resetProgress(barWrap, captionEl) {
  if (barWrap) {
    barWrap.classList.remove('determinate');
    const bar = barWrap.querySelector('.progress-bar');
    if (bar) bar.style.width = '';
  }
  if (captionEl) captionEl.textContent = '';
}
