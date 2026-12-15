import { installFakeDom, FakeElement } from './helpers/fake_dom.js';

installFakeDom();
const { isHeld, openEditStage, isEditStageOpen } = await import('../../static/js/edit_stage.js');
const { addMessage, setMessageHost, messagesEl } = await import('../../static/js/dom.js');
const { state } = await import('../../static/js/state.js');
const { fitBox, editImageList, editStep, editAfterRemoval } = await import('../../static/js/utils.js');

describe('fitBox', () => {
  test.each([
    ['a tall image fills the height', [832, 1216, 1400, 780], { x: 433, y: 0, w: 534, h: 780 }],
    ['a wide image fills the width', [2000, 500, 1000, 780], { x: 0, y: 265, w: 1000, h: 250 }],
    ['a small image is scaled up', [100, 100, 1400, 780], { x: 310, y: 0, w: 780, h: 780 }],
  ])('%s', (_what, args, box) => expect(fitBox(...args)).toEqual(box));

  test('twice the pixels take the same box, so an upscale does not move', () => {
    expect(fitBox(1664, 2432, 1400, 780)).toEqual(fitBox(832, 1216, 1400, 780));
  });
});

describe('walking the session', () => {
  const images = editImageList(['/images/a.png', '/images/v.mp4', '/images/b.png', '/images/a.png', '/images/c.png']);

  test('videos and repeats are left out', () => {
    expect(images).toEqual(['/images/a.png', '/images/b.png', '/images/c.png']);
  });

  test('-1 is older, 1 is newer, and both wrap', () => {
    expect(editStep(images, '/images/c.png', -1)).toBe('/images/b.png');
    expect(editStep(images, '/images/a.png', -1)).toBe('/images/c.png');
    expect(editStep(images, '/images/c.png', 1)).toBe('/images/a.png');
  });

  test('an image that has left the session leads back to the newest', () => {
    expect(editStep(images, '/images/gone.png', -1)).toBe('/images/c.png');
    expect(editStep([], '/images/gone.png', -1)).toBeNull();
  });

  test('a delete shows what took its place, or the new last image', () => {
    expect(editAfterRemoval(['a', 'c'], 1)).toBe('c');
    expect(editAfterRemoval(['a', 'b'], 2)).toBe('b');
    expect(editAfterRemoval([], 0)).toBeNull();
  });

  test('a session of videos has nothing to open', () => {
    state.sessionImages.push('/images/v.mp4');
    expect(openEditStage()).toBe(false);
    expect(isEditStageOpen()).toBe(false);
    state.sessionImages.length = 0;
  });
});

describe('isHeld', () => {
  const node = (classes, dialog = null) => ({
    classList: { contains: c => classes.includes(c) },
    querySelector: () => dialog,
  });

  test.each([
    ['an idle image', node(['img-wrap']), false],
    ['a running job', node(['img-wrap', 'job-running']), true],
    ['an open dialog', node(['img-wrap'], {}), true],
    ['a comparison', node(['ba-container']), true],
    ['nothing', null, true],
  ])('%s', (_what, content, held) => expect(isHeld(content)).toBe(held));
});

test('messages go to the dock while one is set, then back to the chat', () => {
  const dock = new FakeElement();
  const before = messagesEl.children.length;
  setMessageHost(dock);
  addMessage('bot', 'x');
  setMessageHost(null);
  expect([dock.children.length, messagesEl.children.length]).toEqual([1, before]);
  addMessage('bot', 'y');
  expect(messagesEl.children.length).toBe(before + 1);
});
