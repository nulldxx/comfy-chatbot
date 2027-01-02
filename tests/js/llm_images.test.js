import { installFakeDom } from './helpers/fake_dom.js';
import { jest } from '@jest/globals';

installFakeDom();
globalThis.requestAnimationFrame = fn => fn();
const { state } = await import('../../static/js/state.js');
const { messagesEl } = await import('../../static/js/dom.js');
(await import('../../static/js/vendor/purify.js')).default.sanitize = html => html;
const chat = await import('../../static/js/llm_chat.js');

messagesEl.scrollTo = () => {};
const reply = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const settle = () => jest.advanceTimersByTimeAsync(0);
const STEP = { kind: 'image', id: 'p1', prompt: '<b>a cat</b>', shape: 'wide', files: [] };
const FILE = { kind: 'image', url: '/images/a.png', name: 'picture-1.png' };
let streams, makeReply, savedChat;

const saved = (steps, active = []) => ({
  recordingName: 'c', settings: {}, active_images: active,
  messages: [{ role: 'user', content: 'draw' }, { role: 'assistant', content: 'Here', steps }],
});
const cards = () => messagesEl.children.at(-1).children[1].children.filter(c => c.className === 'llm-picture');
function parts(card = cards()[0]) {
  const find = name => card.children.find(c => c.className === name);
  const [make, cancel] = find('llm-permission-buttons').children;
  return {
    make, cancel, title: card.children[0].textContent, prompt: find('llm-picture-prompt'),
    status: find('status-text').textContent, error: find('llm-permission-error').textContent,
    pictures: find('llm-picture-made').children.map(box => box.children[0].src),
  };
}
const sources = () => cards()[0].children[1].children
  .map(({ children: [box, tag] }) => [box.children[0].src, tag && tag.textContent]);
const made = () => globalThis.fetch.mock.calls.filter(([url]) => url.endsWith('/images'))
  .map(([url, init]) => [url, JSON.parse(init.body)]);
const cancelled = () => globalThis.fetch.mock.calls.map(([url]) => url).filter(url => url.startsWith('/api/cancel'));

beforeEach(() => {
  jest.useFakeTimers();
  streams = [];
  makeReply = reply({ job_id: 'j1' });
  savedChat = saved([STEP]);
  globalThis.EventSource = class {
    constructor(url) { this.url = url; this.close = jest.fn(); streams.push(this); }
    say(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
  };
  globalThis.fetch = jest.fn(async url => {
    if (url.endsWith('/images')) return makeReply;
    if (url.startsWith('/api/chats/')) return reply(savedChat);
    return reply({ ok: true });
  });
  chat.leaveLlmChat();
  messagesEl.innerHTML = '';
  Object.assign(state, { chatKind: 'llm', recordingName: 'c', llmChat: {}, history: [] });
});
afterEach(() => { chat.leaveLlmChat(); jest.useRealTimers(); });
afterAll(() => { state.chatKind = 'image'; });

test('a proposal is a card, and only a click makes the picture, with the prompt as changed', async () => {
  chat.showSavedLlmChat(saved([STEP]));
  await settle();
  expect(made()).toEqual([]);
  expect(parts().prompt.value).toBe('<b>a cat</b>');
  expect([parts().title, parts().make.textContent, parts().cancel.hidden]).toEqual(['🎨 New picture', 'Make picture', true]);
  parts().prompt.value = ' a dog ';
  parts().make.click();
  expect([parts().make.hidden, parts().cancel.hidden, parts().prompt.readOnly]).toEqual([true, false, true]);
  await settle();
  expect(made()).toEqual([['/api/llm-chats/c/images', { id: 'p1', prompt: 'a dog' }]]);
  streams[0].say({ type: 'done', files: [FILE] });
  expect(parts().pictures).toEqual(['/images/a.png']);
  expect([parts().make.textContent, parts().make.hidden]).toEqual(['Make another', false]);
});

test('an edit shows its source', () => {
  chat.showSavedLlmChat(saved([{ ...STEP, source: { url: '/references-file/x.png', name: 'x.png' } }]));
  expect(parts().title).toBe('🎨 Edit of x.png');
  expect(sources()).toEqual([['/references-file/x.png', undefined]]);
});

test('an edit of several pictures shows each with its tag', () => {
  chat.showSavedLlmChat(saved([{ ...STEP, source: { url: '/references-file/man.png', name: 'man.png' },
    others: [{ url: '/images/mug.png', name: 'mug.png' }] }]));
  expect(parts().title).toBe('🎨 Edit of man.png with mug.png');
  expect(sources()).toEqual([['/references-file/man.png', '<image1>'], ['/images/mug.png', '<image2>']]);
});

test('an empty prompt, a refusal and a failure leave the button', async () => {
  chat.showSavedLlmChat(saved([STEP]));
  parts().prompt.value = ' ';
  parts().make.click();
  expect(made()).toEqual([]);
  expect(parts().error).toContain('prompt');
  parts().prompt.value = 'a';
  makeReply = reply({ error: 'gone' }, 404);
  parts().make.click();
  await settle();
  expect([parts().error, parts().make.hidden]).toEqual(['gone', false]);
  makeReply = reply({ job_id: 'j1' });
  parts().make.click();
  await settle();
  streams[0].say({ type: 'error', message: 'no LoRA' });
  expect([parts().error, parts().make.hidden]).toEqual(['no LoRA', false]);
});

test('cancel works even before the job has an id', async () => {
  chat.showSavedLlmChat(saved([STEP]));
  parts().make.click();
  parts().cancel.click();
  expect(cancelled()).toEqual([]);
  await settle();
  expect(cancelled()).toEqual(['/api/cancel/j1']);
  streams[0].say({ type: 'cancelled' });
  expect([parts().error, parts().make.hidden]).toEqual(['', false]);
});

test('opening a chat rejoins its running pictures, and leaving stops the watching', () => {
  chat.showSavedLlmChat(saved([STEP, { ...STEP, id: 'p2' }], [{ id: 'p2', job_id: 'j2', prompt: 'a fox' }]));
  expect(parts(cards()[1]).prompt.value).toBe('a fox');
  expect(streams.map(s => s.url)).toEqual(['/api/progress/j2']);
  expect(cards().map(card => parts(card).make.hidden)).toEqual([false, true]);
  chat.leaveLlmChat();
  expect(streams[0].close).toHaveBeenCalled();
  expect(cancelled()).toEqual([]);
});

test('a lost connection finds the job again, or what it saved', async () => {
  chat.showSavedLlmChat(saved([STEP]));
  parts().make.click();
  await settle();
  savedChat = saved([STEP], [{ id: 'p1', job_id: 'j1' }]);
  streams[0].onerror();
  await jest.advanceTimersByTimeAsync(2000);
  expect(streams).toHaveLength(2);
  savedChat = saved([{ ...STEP, files: [FILE] }]);
  streams[1].onerror();
  await jest.advanceTimersByTimeAsync(2000);
  expect([parts().pictures, parts().error]).toEqual([['/images/a.png'], '']);
});

test('a picture that is gone says so', () => {
  chat.showSavedLlmChat(saved([{ ...STEP, files: [FILE] }]));
  const box = cards()[0].children.find(c => c.className === 'llm-picture-made').children[0];
  box.children[0].listeners.error[0]();
  expect(box.textContent).toContain('picture-1.png is no longer here');
  expect(box.children).toEqual([]);
});
