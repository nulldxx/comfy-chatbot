import { installFakeDom } from './helpers/fake_dom.js';
import { jest } from '@jest/globals';

installFakeDom();
let source = null;
globalThis.EventSource = class {
  constructor(url) { this.url = url; source = this; }
  close() { this.closed = true; }
};

const { attachSequenceRunStream, addRunHeader } = await import('../../static/js/sequence_stream.js');
const { initChatMedia } = await import('../../static/js/media.js');
const { state } = await import('../../static/js/state.js');
const { messagesEl } = await import('../../static/js/dom.js');
initChatMedia({ scheduleRecordSave() {} });

const emit = msg => source.onmessage({ data: JSON.stringify(msg) });
const bubbles = () => messagesEl.children.map(wrap => wrap.querySelector('.bubble'));
const status = bubble => bubble.querySelector('.status-text').textContent;

function watch(opts = {}) {
  const { statusBubble, cancelBtn } = addRunHeader('Starting…');
  const handlers = { onDone: jest.fn(), onFail: jest.fn(), ...opts };
  attachSequenceRunStream('job', statusBubble, cancelBtn, handlers);
  return { statusBubble, ...handlers };
}

beforeEach(() => {
  messagesEl.innerHTML = '';
  state.sessionImages.length = 0;
  state.liveRunSession = 'chat';
});

test('a shot opens a shell and its image closes it', () => {
  watch();
  emit({ type: 'shot', prompt: 'a bird', label: ' (1/2)' });
  const shell = bubbles().at(-1);
  emit({ type: 'progress', message: 'Queued' });
  expect(status(shell)).toBe('Queued (1/2)');
  emit({ type: 'image', url: '/images/a.png', prompt: 'a bird' });
  expect(status(shell)).toMatch(/^Done — 1 result in [\d.]+s \(1\/2\)$/);
  expect(state.sessionImages).toEqual(['/images/a.png']);
  expect(state.imagePrompts['/images/a.png']).toBe('a bird');
});

test('an image already in the session is not drawn again', () => {
  state.sessionImages.push('/images/a.png');
  watch();
  emit({ type: 'image', url: '/images/a.png' });
  expect(bubbles()).toHaveLength(1);
});

test('a failed shot pauses with the retry hint', () => {
  watch();
  emit({ type: 'shot', prompt: 'p' });
  emit({ type: 'shot_failed', error: 'boom' });
  expect(bubbles().at(-1).querySelector('.status-text').innerHTML).toContain('press ⟳ to retry');
});

test('replayed shots are skipped until caught_up, but the end is not', () => {
  const run = watch({ replay: true });
  emit({ type: 'shot', prompt: 'old' });
  expect(bubbles()).toHaveLength(1);
  emit({ type: 'caught_up' });
  emit({ type: 'shot', prompt: 'new' });
  expect(bubbles()).toHaveLength(3);
  emit({ type: 'done', images: ['/images/a.png', '/images/b.mp4'], batch: true });
  expect(run.statusBubble.innerHTML).toContain('Batch complete — 1 image(s), 1 video(s)');
  expect(run.onDone).toHaveBeenCalled();
  expect(state.liveRunSession).toBeNull();
});

test.each([
  [{ type: 'cancelled' }, 'Cancelled'],
  [{ type: 'error', message: 'Grok failed' }, 'Grok failed'],
])('%o ends the run as failed', (msg, reason) => {
  const run = watch();
  emit(msg);
  expect(run.statusBubble.innerHTML).toContain(reason);
  expect(run.onFail).toHaveBeenCalledWith(reason);
  expect(source.closed).toBe(true);
});

test('an unusable LLM reply is folded under the error', () => {
  const { statusBubble } = watch();
  emit({ type: 'error', message: 'invalid JSON', reply: '{"prompts": [<b>' });
  expect(statusBubble.innerHTML).toContain('<details class="llm-reply">');
  expect(statusBubble.innerHTML).toContain('{"prompts": [&lt;b&gt;');

  const other = watch();
  emit({ type: 'error', message: 'model not found' });
  expect(other.statusBubble.innerHTML).not.toContain('<details');
});

test('a dropped connection ends the run as failed', () => {
  const run = watch();
  source.onerror();
  expect(run.onFail).toHaveBeenCalledWith('Connection lost');
});
