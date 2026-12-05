import { installFakeDom, FakeElement } from './helpers/fake_dom.js';
import { jest } from '@jest/globals';

installFakeDom();
const { appendChatImage, initChatMedia, whileDisabled, restoreOnFailure, OVERLAY_ACTIONS } =
  await import('../../static/js/media.js');
const { showI2IDialog, showRegenDialog } = await import('../../static/js/dialogs.js');
const { state } = await import('../../static/js/state.js');
const { sendBtn } = await import('../../static/js/dom.js');

const deps = {
  scheduleRecordSave: jest.fn(),
  runDefaultMacroOnImage: jest.fn(() => Promise.resolve()),
  extractLastFrame: jest.fn(() => Promise.resolve()),
};
initChatMedia(deps);

const render = url => appendChatImage(new FakeElement(), url);
const classes = el => el.children.map(c => c.className || c.tagName);
const button = (wrap, cls) => wrap.children.flatMap(c => [c, ...c.children]).find(c => c.className === cls);
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const press = (el, type = 'click', event = {}) =>
  el.listeners[type].forEach(fn => fn({ preventDefault() {}, stopPropagation() {}, ...event }));

beforeEach(() => {
  jest.clearAllMocks();
  sendBtn.disabled = false;
  state.videoStory = null;
  state.lastFrameUrl = null;
  for (const k of Object.keys(state.videoSources)) delete state.videoSources[k];
  for (const k of Object.keys(state.imageMasks)) delete state.imageMasks[k];
});

describe('overlay buttons', () => {
  test('an image gets its buttons in a fixed order', () => {
    expect(classes(render('/images/a.png'))).toEqual([
      'IMG', 'img-del', 'img-face', 'img-up', 'img-redo', 'img-i2i', 'img-inpaint',
      'img-crop', 'img-i2v', 'img-lastframe', 'img-edit-meta', 'img-macro',
    ]);
  });

  test('an image with a remembered mask also offers re-inpaint', () => {
    state.imageMasks['/images/a.png'] = { maskB64: 'x' };
    expect(classes(render('/images/a.png')).at(-1)).toBe('img-reinpaint');
  });

  test('a video gets delete, then a holder of its own buttons', () => {
    const wrap = render('/images/a.mp4');
    expect(classes(wrap)).toEqual(['VIDEO', 'img-del', 'img-topleft']);
    expect(classes(wrap.children[2])).toEqual(['img-cut', 'img-story-next', 'img-video-redo']);
    expect(button(wrap, 'img-del').title).toBe('Delete video');
  });

  test('⏭ and ↺ are hidden without a story shot or a record of the video', () => {
    const wrap = render('/images/a.mp4');
    expect(button(wrap, 'img-story-next').style.display).toBe('none');
    expect(button(wrap, 'img-video-redo').hidden).toBe(true);

    state.videoSources['/images/b.mp4'] = { kind: 't2v', prompt: 'p' };
    expect(button(render('/images/b.mp4'), 'img-video-redo').hidden).toBe(false);
  });

  test('every action has a class, an icon, a media type and a handler', () => {
    for (const action of OVERLAY_ACTIONS) {
      expect(action.cls).toMatch(/^img-/);
      expect(action.icon).toBeTruthy();
      expect(action.media.length).toBeGreaterThan(0);
      expect(typeof action.onClick).toBe('function');
    }
  });

  test('rendering schedules a session save', () => {
    render('/images/a.png');
    expect(deps.scheduleRecordSave).toHaveBeenCalledTimes(1);
  });
});

describe('clicking', () => {
  test('a button that starts a job does nothing while another runs', () => {
    const macro = button(render('/images/a.png'), 'img-macro');
    sendBtn.disabled = true;
    press(macro);
    expect(deps.runDefaultMacroOnImage).not.toHaveBeenCalled();
  });

  test('is disabled while its job runs', async () => {
    const macro = button(render('/images/a.png'), 'img-macro');
    press(macro);
    expect(macro.disabled).toBe(true);
    press(macro);
    await settle();
    expect(macro.disabled).toBe(false);
    expect(deps.runDefaultMacroOnImage).toHaveBeenCalledTimes(1);
  });

  test('whileDisabled restores quietly after a cancelled dialog', async () => {
    const btn = { disabled: false };
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    await whileDisabled(btn, () => Promise.reject());
    expect(btn.disabled).toBe(false);
    expect(log).not.toHaveBeenCalled();
    await whileDisabled(btn, () => { throw new Error('bug'); });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  test('restoreOnFailure re-enables only when the task fails', async () => {
    const btn = { disabled: false };
    await restoreOnFailure(btn, () => Promise.resolve());
    expect(btn.disabled).toBe(true);
    const onError = jest.fn();
    await restoreOnFailure(btn, () => Promise.reject(new Error('no')), onError);
    expect(btn.disabled).toBe(false);
    expect(onError).toHaveBeenCalled();
  });
});

describe('pre-run dialogs', () => {
  const card = host => host.children[0].children[0];
  const part = (host, cls) => card(host).children.find(c => c.className === cls);
  const action = (host, text) => part(host, 'img-i2i-dialog-actions').children.find(b => b.textContent === text);

  test('OK resolves with the trimmed prompt and the denoise', async () => {
    const host = new FakeElement();
    const answer = showI2IDialog(host, '  hello ', 0.35);
    press(action(host, 'OK'));
    await expect(answer).resolves.toEqual({ prompt: 'hello', denoise: 0.35 });
    expect(host.children).toHaveLength(0);
  });

  test('the extra button resolves with extra set', async () => {
    const host = new FakeElement();
    const answer = showI2IDialog(host, 'p', 0.5, 'Face detail', { extraAction: { label: 'More' } });
    press(action(host, 'More'));
    await expect(answer).resolves.toEqual({ prompt: 'p', denoise: 0.5, extra: true });
  });

  test('regenerate resolves with steps, and Escape rejects', async () => {
    const host = new FakeElement();
    const answer = showRegenDialog(host, 'p', 20);
    press(action(host, 'OK'));
    await expect(answer).resolves.toEqual({ prompt: 'p', steps: 20 });

    const cancelled = showRegenDialog(host, 'p', 20);
    press(part(host, 'img-i2i-dialog-prompt'), 'keydown', { key: 'Escape' });
    await expect(cancelled).rejects.toBeUndefined();
  });
});
