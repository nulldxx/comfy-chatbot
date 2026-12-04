// Slideshows, review grids, video splicing and privacy mode.

import { addMessage } from '../dom.js';
import { escapeHtml, isVideoUrl } from '../utils.js';
import { state } from '../state.js';
import { createSlideshow } from '../slideshow.js';
import { renderReviewGrid, renderCompositeGrid } from '../grids.js';
import { setPrivacyMode, isPrivacyMode } from '../privacy.js';

function showGallerySlideshow({ raw, cmd }) {
  addMessage('user', escapeHtml(raw), raw);
  const todayOnly = cmd === '/slideshow-today';
  const reverse   = cmd === '/slideshow-reverse';
  const bubble = addMessage('bot', '<div class="status-text">Loading images…</div>');
  fetch(todayOnly ? '/api/images?filter=today' : '/api/images')
    .then(r => r.json())
    .then(images => {
      if (!images.length) {
        bubble.innerHTML = todayOnly
          ? 'No images generated today — try <code>/slideshow-all</code> for all images.'
          : 'No images yet — generate some first!';
        return;
      }
      if (!reverse) images = images.slice().reverse();
      state.activeSlideshowCtrl = createSlideshow(bubble, images);
    })
    .catch(() => { bubble.innerHTML = '<span style="color:var(--danger)">⚠ Failed to load images.</span>'; });
}

function showGalleryReview({ raw, cmd, gridRunners }) {
  addMessage('user', escapeHtml(raw), raw);
  const todayOnly = cmd === '/review-today';
  const bubble = addMessage('bot', '<div class="status-text">Loading images…</div>');
  fetch(todayOnly ? '/api/images?filter=today' : '/api/images')
    .then(r => r.json())
    .then(images => {
      if (!images.length) {
        bubble.innerHTML = todayOnly
          ? 'No images generated today — try <code>/review-all</code> for every image.'
          : 'No images yet — generate some first!';
        return;
      }
      renderReviewGrid(bubble, images.slice().reverse(), gridRunners);
    })
    .catch(() => { bubble.innerHTML = '<span style="color:var(--danger)">⚠ Failed to load images.</span>'; });
}

export const galleryCommands = [
  {
    name: '/privacy',
    usage: '/privacy',
    summary: 'toggle privacy mode (media hidden until hovered)',
    args: '',
    help: 'toggle privacy mode — covers every image and video in the chat and its grids with an opaque panel that lifts while the mouse is over it; type it again to turn it off',
    notes: 'remembered per browser, not per chat &nbsp;·&nbsp; the lightbox and slideshow are not masked &nbsp;·&nbsp; on touch screens a tap reveals an item',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      setPrivacyMode(!isPrivacyMode());
      deps.updateHeaderStatus();
      if (isPrivacyMode()) {
        addMessage('bot', 'Privacy mode <strong style="color:var(--neon)">ON</strong> — images and videos are hidden until you hover over them. Remembered in this browser only; type <code>/privacy</code> again to turn it off.');
      } else {
        addMessage('bot', 'Privacy mode <strong>OFF</strong> — images and videos are shown again.');
      }
    },
  },
  {
    name: '/slideshow-session',
    usage: '/slideshow-session',
    summary: 'browse this session\'s images',
    args: '',
    help: 'browse this session\'s images',
    notes: '← → keys on desktop &nbsp;·&nbsp; Del deletes the current image &nbsp;·&nbsp; swipe left/right on mobile &nbsp;·&nbsp; auto-advances every 3s',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No images from this session yet — generate some first!');
        return;
      }
      const bubble = addMessage('bot', '');
      state.activeSlideshowCtrl = createSlideshow(bubble, state.sessionImages.slice());
    },
  },
  {
    name: '/slideshow',
    usage: '/slideshow <n>',
    summary: 'browse the last N images, oldest first',
    args: ' ',
    help: 'browse the last N images, oldest first',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      const n = parseInt(parts[1], 10);
      if (!Number.isInteger(n) || n < 1) {
        addMessage('bot', 'Usage: <code>/slideshow &lt;n&gt;</code> — browse the last N images, oldest first.');
        return;
      }
      const bubble = addMessage('bot', '<div class="status-text">Loading images…</div>');
      fetch('/api/images')
        .then(r => r.json())
        .then(images => {
          if (!images.length) {
            bubble.innerHTML = 'No images yet — generate some first!';
            return;
          }
          state.activeSlideshowCtrl = createSlideshow(bubble, images.slice(0, n).reverse());
        })
        .catch(() => { bubble.innerHTML = '<span style="color:var(--danger)">⚠ Failed to load images.</span>'; });
    },
  },
  {
    name: '/slideshow-all',
    usage: '/slideshow-all',
    summary: 'browse every image, oldest first',
    args: '',
    help: 'browse every image, oldest first',
    run: showGallerySlideshow,
  },
  {
    name: '/slideshow-today',
    usage: '/slideshow-today',
    summary: 'browse today\'s images, oldest first',
    args: '',
    help: 'browse today\'s images, oldest first',
    run: showGallerySlideshow,
  },
  {
    name: '/slideshow-reverse',
    usage: '/slideshow-reverse',
    summary: 'browse every image, newest first',
    args: '',
    help: 'browse every image, newest first',
    run: showGallerySlideshow,
  },
  {
    name: '/review-session',
    usage: '/review-session',
    summary: 'grid of this session\'s images (tap to view, trash to delete)',
    args: '',
    help: 'grid of this session\'s images',
    run({ raw, gridRunners }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No images from this session yet — generate some first!');
        return;
      }
      const bubble = addMessage('bot', '');
      renderReviewGrid(bubble, state.sessionImages.slice(), {
        ...gridRunners,
        onReorder: (urls) => { state.sessionImages.splice(0, state.sessionImages.length, ...urls); },
      });
    },
  },
  {
    name: '/video-splice',
    usage: '/video-splice',
    summary: 'drag to reorder this session\'s videos, tick which to include, then ✓ to join them into one',
    args: '',
    help: 'drag this session\'s videos into order, tick which to include, then press ✓ to join them into one clip',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      const videos = state.sessionImages.filter(isVideoUrl);
      if (videos.length < 2) {
        addMessage('bot', videos.length
          ? 'Only one video in this session — generate at least two to splice.'
          : 'No videos from this session yet — generate some with image2video first!');
        return;
      }
      const bubble = addMessage('bot', '');
      renderCompositeGrid(bubble, videos, { compositeVideos: deps.compositeVideos });
    },
  },
  {
    name: '/review',
    usage: '/review <n>',
    summary: 'grid of the last N images, oldest first',
    args: ' ',
    help: 'grid of the last N images, oldest first',
    run({ raw, parts, gridRunners }) {
      addMessage('user', escapeHtml(raw), raw);
      const n = parseInt(parts[1], 10);
      if (!Number.isInteger(n) || n < 1) {
        addMessage('bot', 'Usage: <code>/review &lt;n&gt;</code> — grid of the last N images, oldest first.');
        return;
      }
      const bubble = addMessage('bot', '<div class="status-text">Loading images…</div>');
      fetch('/api/images')
        .then(r => r.json())
        .then(images => {
          if (!images.length) {
            bubble.innerHTML = 'No images yet — generate some first!';
            return;
          }
          renderReviewGrid(bubble, images.slice(0, n).reverse(), gridRunners);
        })
        .catch(() => { bubble.innerHTML = '<span style="color:var(--danger)">⚠ Failed to load images.</span>'; });
    },
  },
  {
    name: '/review-all',
    usage: '/review-all',
    summary: 'grid of every image (tap to view, trash to delete)',
    args: '',
    help: 'grid of every image, oldest first (tap to view, trash to delete)',
    run: showGalleryReview,
  },
  {
    name: '/review-today',
    usage: '/review-today',
    summary: 'grid of today\'s images (tap to view, trash to delete)',
    args: '',
    help: 'grid of today\'s images, oldest first',
    run: showGalleryReview,
  },
];
