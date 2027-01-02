import { installFakeDom } from './helpers/fake_dom.js';
import { jest } from '@jest/globals';

installFakeDom();
globalThis.requestAnimationFrame = fn => fn();
globalThis.FormData = class { append() {} };
const { state } = await import('../../static/js/state.js');
const { inputEl, messagesEl, sendBtn } = await import('../../static/js/dom.js');
// The real one needs a real DOM.
(await import('../../static/js/vendor/purify.js')).default.sanitize = html => html;
const chat = await import('../../static/js/llm_chat.js');

messagesEl.scrollTo = () => {};
const reply = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const bubbles = () => messagesEl.children.map(m => m.children[1]);
const trayEl = globalThis.document.getElementById('attach-tray');
let streams, turnReply;

beforeEach(() => {
  streams = [];
  turnReply = reply({ job_id: 'j1' });
  globalThis.EventSource = class {
    constructor(url) { this.url = url; this.close = jest.fn(); streams.push(this); }
    say(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
  };
  globalThis.fetch = jest.fn(async url => {
    if (url.endsWith('/turn')) return turnReply;
    if (url === '/api/upload-reference') return reply({ url: '/references-file/a.png' });
    if (url.startsWith('/api/llm-models')) return reply({ models: ['g', 'q'], chat_default: 'q' });
    return reply({ ok: true });
  });
  chat.leaveLlmChat();
  messagesEl.innerHTML = '';
  Object.assign(state, {
    chatKind: 'llm', llmChat: { system: 'S', model: 'g' }, recordingName: 'temp-1', currentServer: null, history: [],
  });
  inputEl.value = '';
});
afterAll(() => { chat.leaveLlmChat(); state.chatKind = 'image'; });

const sent = suffix => globalThis.fetch.mock.calls.filter(([url]) => url.endsWith(suffix))
  .map(([, init]) => init.body && JSON.parse(init.body));

async function ask(text) {
  inputEl.value = text;
  await chat.sendLlmMessage();
}

test('a turn sends the question and settings, then takes the chat\'s new name', async () => {
  await ask('# hello');
  expect(sent('/temp-1/turn')).toEqual([{ text: '# hello', attachments: [], system: 'S', model: 'g', memory: false }]);
  expect(sendBtn.textContent).toBe('Stop');
  streams[0].say({ type: 'delta', text: 'Hi' });
  streams[0].say({ type: 'done', text: 'Hi Ann', stopped: false, name: 'greeting' });
  expect(state.recordingName).toBe('greeting');
  expect(sendBtn.textContent).toBe('Send');
  expect(chat.isAnswering()).toBe(false);
  expect(bubbles()).toHaveLength(2);
});

test('a failed question goes back in the box, ahead of what was typed since', async () => {
  await ask('one');
  inputEl.value = 'two';
  streams[0].say({ type: 'error', message: 'ComfyUI is busy' });
  expect(inputEl.value).toBe('one\ntwo');
  expect(bubbles()).toHaveLength(1);
  expect(bubbles()[0].innerHTML).toContain('ComfyUI is busy');

  turnReply = reply({ error: 'still being answered' }, 409);
  await ask('three');
  expect(inputEl.value).toBe('three');
  expect(chat.isAnswering()).toBe(false);
});

test('Stop cancels the job, even one that has not started yet', async () => {
  inputEl.value = 'one';
  const asked = chat.sendLlmMessage();
  chat.stopLlmTurn();
  await asked;
  expect(sent('/api/cancel/j1')).toHaveLength(1);
});

test('leaving stops watching without cancelling, and late events are ignored', async () => {
  await ask('one');
  chat.leaveLlmChat();
  expect(streams[0].close).toHaveBeenCalled();
  expect(sent('/api/cancel/j1')).toHaveLength(0);
  expect(chat.isAnswering()).toBe(false);
});

test('opening a chat shows its messages and rejoins an answer', () => {
  chat.showSavedLlmChat({
    recordingName: 'saved', system: 'P', settings: { model: null, server: { address: 'b:1', name: 'B', os: 'unix' } },
    messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }],
    active_turn: { job_id: 'j9', question: { role: 'user', content: 'c' } },
  });
  expect(state.llmChat).toEqual({ system: 'P', model: null, memory: false });
  expect(state.currentServer.address).toBe('b:1');
  expect(bubbles()).toHaveLength(4);
  expect(streams[0].url).toBe('/api/progress/j9');
  expect(sent('/saved')).toHaveLength(0);            // opening it changes nothing
});

test('attachments: uploaded, sent with the question, returned if it fails', async () => {
  chat.attachFiles([{ name: 'a.png', type: 'image/png' }]);
  expect(sendBtn.disabled).toBe(true);
  await settle();
  expect(sendBtn.disabled).toBe(false);
  await ask('');
  const file = { kind: 'image', url: '/references-file/a.png', name: 'a.png' };
  expect(sent('/temp-1/turn')[0].attachments).toEqual([file]);
  expect(trayEl.hidden).toBe(true);
  streams[0].say({ type: 'error', message: 'x' });
  expect(trayEl.hidden).toBe(false);
  await ask('again');
  expect(sent('/temp-1/turn')[1].attachments).toEqual([file]);
});

test('attachments that are not sent are deleted: removed, still uploading or left behind', async () => {
  const deleted = () => globalThis.fetch.mock.calls.filter(([, init]) => init && init.method === 'DELETE').map(([url]) => url);
  const attach = () => chat.attachFiles([{ name: 'a.png', type: 'image/png' }]);
  const remove = () => trayEl.children.at(-1).children.find(c => c.className === 'attach-remove').click();
  attach();
  await settle();
  remove();
  expect(deleted()).toEqual(['/api/attachments/a.png']);
  attach();
  remove();
  expect(deleted()).toHaveLength(1);
  await settle();
  expect(deleted()).toHaveLength(2);
  attach();
  await settle();
  chat.leaveLlmChat();
  expect(deleted()).toHaveLength(3);
  attach();
  await settle();
  await ask('look');
  chat.leaveLlmChat();
  expect(deleted()).toHaveLength(3);
});

test('sound and other files are refused', () => {
  const kinds = [['Sales.CSV', 'text/csv'], ['a.json', 'application/json'], ['a.html', 'text/html'], ['a.mp3', 'audio/mpeg'], ['a.webm', ''], ['a.pdf', 'application/pdf'], ['a.ts', 'video/mp2t'], ['a.docx', ''], ['a.png', 'image/png']]
    .map(([name, type]) => chat.attachmentKind({ name, type }));
  expect(kinds).toEqual(['data', 'data', 'data', 'audio', 'video', 'data', 'data', null, 'image']);
  chat.attachFiles([{ name: 'a.mp3', type: 'audio/mpeg' }]);
  expect(bubbles()[0].innerHTML).toContain('sound isn\'t supported yet');
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

test('the settings are saved when the server changes, but not when the picker is first drawn', async () => {
  chat.syncLlmHeader();
  await settle();
  expect(sent('/api/llm-chats/temp-1')).toHaveLength(0);
  state.currentServer = { address: 'b:1', name: 'B', os: 'unix' };
  chat.syncLlmHeader();
  await settle();
  expect(sent('/api/llm-chats/temp-1')).toEqual([
    { system: 'S', model: 'g', memory: false, server: 'b:1', server_os: 'unix', server_name: 'B' }]);
});

test('coming back to the page watches the answer afresh, without doubling its text', async () => {
  await ask('one');
  streams[0].say({ type: 'delta', text: 'Hel' });
  chat.resumeLlmTurn();
  expect(streams[0].close).toHaveBeenCalled();
  expect(streams).toHaveLength(2);
  streams[1].say({ type: 'delta', text: 'Hel' });
  streams[1].say({ type: 'delta', text: 'lo' });
  expect(bubbles()[1].children.find(c => c.className === 'llm-md').innerHTML).toContain('<p>Hello</p>');
  streams[1].say({ type: 'done', text: 'Hello', stopped: false });
  chat.resumeLlmTurn();                              // nothing left to watch
  expect(streams).toHaveLength(2);
});

describe('a lost connection', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('a chat renamed meanwhile is found through its job', async () => {
    const { fetch } = globalThis;
    globalThis.fetch = jest.fn(async url => (url === '/api/chats/temp-1' ? reply({ error: 'gone' }, 404) : fetch(url)));
    await ask('one');
    streams[0].onerror();
    await jest.advanceTimersByTimeAsync(2000);
    expect(streams).toHaveLength(2);
    expect(streams[1].url).toBe('/api/progress/j1');
    streams[1].say({ type: 'done', text: 'Hi', stopped: false, name: 'greeting' });
    expect(state.recordingName).toBe('greeting');
    expect(inputEl.value).toBe('');
  });

  test('if the job is gone too, the question goes back in the box', async () => {
    const { fetch } = globalThis;
    globalThis.fetch = jest.fn(async url => (url === '/api/chats/temp-1' ? reply({ error: 'gone' }, 404) : fetch(url)));
    await ask('one');
    streams[0].onerror();
    await jest.advanceTimersByTimeAsync(2000);
    streams[1].onerror();
    await jest.advanceTimersByTimeAsync(2000);
    expect(streams).toHaveLength(2);
    expect(inputEl.value).toBe('one');
  });

  test('a reconnection already waiting gives way to coming back', async () => {
    await ask('one');
    streams[0].onerror();
    chat.resumeLlmTurn();
    await jest.advanceTimersByTimeAsync(5000);
    expect(streams).toHaveLength(2);
  });
});

test('a file can be changed before it is uploaded', async () => {
  const prepare = jest.fn(async () => ({ name: 'a.jpg' }));
  const append = jest.spyOn(globalThis.FormData.prototype, 'append');
  chat.attachFiles([{ name: 'a.heic', type: 'image/heic' }], { prepare });
  await settle();
  expect(append).toHaveBeenCalledWith('file', { name: 'a.jpg' });
});

test('a Python run: code and output as text, and its files under the answer', async () => {
  await ask('plot it');
  const steps = [{ kind: 'python', code: 'print("<b>")', output: '<b>\n', files: [
    { kind: 'image', url: '/references-file/c.png', name: 'chart.png' },
    { kind: 'data', url: '/references-file/d.csv', name: 'out.csv' }] },
  { kind: 'python', code: '1/0', output: '', files: [], error: 'ended with an error' }];
  streams[0].say({ type: 'done', text: 'Here', stopped: false, steps });
  const { children } = bubbles()[1];
  const made = children.filter(c => c.className === 'llm-media').map(c => c.children[0]);
  expect(made[0].src).toBe('/references-file/c.png');
  expect([made[1].href, made[1].download]).toEqual(['/references-file/d.csv', 'out.csv']);
  const fold = children.find(c => c.className === 'llm-steps');
  expect(fold.children[0].textContent).toBe('🐍 2 Python runs');
  const rows = fold.children[1].children;
  expect(rows[0].children[0].children.map(pre => pre.textContent)).toEqual(['print("<b>")', '<b>\n']);
  expect(rows[1].children[1].textContent).toContain('ended with an error');
});

test('pictures from the web, each with a link to its source', async () => {
  await ask('cats?');
  const file = (n, title, source) => ({ kind: 'image', url: `/references-file/${n}.jpg`, name: `found-${n}.jpg`, title, source });
  streams[0].say({ type: 'done', text: 'Here', stopped: false, steps: [
    { kind: 'picture_search', query: '<b>', found: 5 },
    { kind: 'page_pictures', url: 'https://a.com', found: 0, error: 'no' },
    { kind: 'pictures', files: [file(1, '<b>Cat</b>', 'https://a.com/1'), file(2, '', 'https://b.com/2'),
      file(3, 'Bad', 'javascript:x')] }] });
  const { children } = bubbles()[1];
  const figures = children.find(c => c.className === 'llm-found').children;
  expect(figures.map(f => f.children[0].children[0].src)).toEqual([1, 2, 3].map(n => `/references-file/${n}.jpg`));
  const links = figures.map(f => f.children[1].children[0]);
  expect(links.map(a => a.textContent)).toEqual(['<b>Cat</b>', 'b.com', 'Bad']);
  expect(links.map(a => a.href)).toEqual(['https://a.com/1', 'https://b.com/2', undefined]);
  const fold = children.find(c => c.className === 'llm-steps');
  expect(fold.children[0].textContent).toBe('🖼️ 1 picture search, 1 page\'s pictures');
  expect(fold.children[1].children[0].children[0].textContent).toBe('“<b>”: looked at 5');
});

test('a failed picture call says why, open unless a picture was proposed after all', async () => {
  const failed = { kind: 'failed', tool: 'edit_image', error: 'there is no such picture', sent: '{"image": "<b>"}' };
  const shown = async steps => {
    await ask('make it blue');
    streams.at(-1).say({ type: 'done', text: 'Here', stopped: false, steps });
    return bubbles().at(-1).children.find(c => c.className === 'llm-steps');
  };
  const fold = await shown([failed]);
  expect(fold.open).toBe(true);
  expect(fold.children[0].textContent).toBe('⚠️ 1 failed tool call');
  const [row, error] = fold.children[1].children[0].children;
  expect(row.children[0].textContent).toBe('{"image": "<b>"}');
  expect(error.textContent).toBe(' — there is no such picture');
  expect((await shown([{ kind: 'image', id: 'p', prompt: 'x', files: [] }, failed])).open).toBe(false);
  const without = await shown([{ kind: 'no_tools', error: 'no' }]);
  expect([without.open, without.children[0].textContent]).toEqual([false, '⚠️ 1 answer without tools']);
});

test('what was read in a document', async () => {
  await ask('the end?');
  const steps = [{ kind: 'find', name: '<b>.pdf', text: 'deposit', matches: 0 },
    { kind: 'document', name: '<b>.pdf', pages: [41, 43] }, { kind: 'document', name: '<b>.pdf', pages: [9, 9] }];
  streams[0].say({ type: 'done', text: 'Here', stopped: false, steps });
  const fold = bubbles()[1].children.find(c => c.className === 'llm-steps');
  expect(fold.children[0].textContent).toBe('📄 2 readings, 1 search in a file');
  expect(fold.children[1].children.map(row => row.children[0].textContent)).toEqual(
    ['“deposit” in <b>.pdf: not found', '<b>.pdf, pages 41–43', '<b>.pdf, page 9']);
});

test('which earlier chats were used', async () => {
  await ask('the boiler?');
  const steps = [{ kind: 'chat_search', query: '<i>boiler', chats: ['<b>heating', 'house'] },
    { kind: 'chat_search', query: 'x', chats: [] }, { kind: 'chat', name: '<b>heating', pages: [1, 3] }];
  streams[0].say({ type: 'done', text: 'Here', stopped: false, steps });
  const fold = bubbles()[1].children.find(c => c.className === 'llm-steps');
  expect(fold.children[0].textContent).toBe('💬 2 searches in earlier chats, 1 earlier chat read');
  expect(fold.children[1].children.map(row => row.children[0].textContent)).toEqual(
    ['“<i>boiler”: <b>heating, house', '“x”: nothing found', '<b>heating, pages 1–3']);
});

test('which prompts were used', async () => {
  await ask('my prompts?');
  const steps = [{ kind: 'prompt_search', query: '', found: 7 }, { kind: 'prompt_search', query: '<i>x', found: 0 },
    { kind: 'prompt', name: '<b>house', pages: [1, 1] }];
  streams[0].say({ type: 'done', text: 'Here', stopped: false, steps });
  const fold = bubbles()[1].children.find(c => c.className === 'llm-steps');
  expect(fold.children[0].textContent).toBe('📝 2 searches in your prompts, 1 prompt read');
  expect(fold.children[1].children.map(row => row.children[0].textContent)).toEqual(
    ['all prompts: 7 found', '“<i>x”: nothing found', '<b>house, page 1']);
});

describe('a tool that needs permission', () => {
  const asked = { type: 'permission', id: 'p1', ability: 'web', title: 'Search?', detail: '<b>cats</b>', note: 'N' };
  const card = () => bubbles()[1].children.find(c => c.className === 'llm-permission');
  const buttons = () => card().children.find(c => c.className === 'llm-permission-buttons').children;

  test('is asked about, answered, and asked about again on a replay', async () => {
    await ask('cats?');
    streams[0].say(asked);
    expect(card().children[1].textContent).toBe('<b>cats</b>');
    buttons()[0].listeners.click[0]();
    expect(buttons()[1].disabled).toBe(true);
    await settle();
    expect(sent('/api/tool-permission/j1')).toEqual([{ id: 'p1', allow: true }]);
    expect(card()).toBeUndefined();

    streams[0].say(asked);
    chat.resumeLlmTurn();
    expect(card()).toBeUndefined();
    streams[1].say(asked);
    expect(card()).toBeDefined();
    streams[1].say({ type: 'permission_closed', id: 'p1', allowed: false });
    expect(card()).toBeUndefined();
  });

  test('can be answered again if that failed, but not once it is closed', async () => {
    await ask('cats?');
    streams[0].say(asked);
    const answers = [reply({ error: 'broke' }, 500), reply({ error: 'late' }, 409)];
    globalThis.fetch = jest.fn(async () => answers.shift());
    buttons()[1].listeners.click[0]();
    await settle();
    expect(buttons()[1].disabled).toBe(false);
    expect(card().children.at(-1).textContent).toContain('broke');
    buttons()[1].listeners.click[0]();
    await settle();
    expect(card()).toBeUndefined();
  });

  test('goes when the answer is stopped', async () => {
    await ask('cats?');
    streams[0].say(asked);
    chat.stopLlmTurn();
    expect(card()).toBeUndefined();
  });
});

test('what was looked up is shown', async () => {
  await ask('news?');
  const steps = [
    { kind: 'from a newer server' },
    { kind: 'search', query: 'news', results: ['https://a.com'] },
    { kind: 'page', url: 'https://a.com', title: '<b>A</b>' },
    { kind: 'page', url: 'javascript:x', title: '', error: 'no' }];
  streams[0].say({ type: 'done', text: 'Hi', stopped: false, steps });
  const shown = () => bubbles()[1].children.find(c => c.className === 'llm-steps');
  expect(shown().children[0].textContent).toBe('🌐 1 search, 2 pages');
  const rows = shown().children[1].children;
  expect(rows[1].children[0].textContent).toBe('<b>A</b>');
  expect(rows[1].children[0].href).toBe('https://a.com');
  expect(rows[2].children[0].href).toBeUndefined();
  expect(rows[2].children[1].textContent).toBe(' — no');

  chat.leaveLlmChat();
  chat.showSavedLlmChat({
    recordingName: 'saved', settings: {},
    messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b', web: steps }],
  });
  expect(shown().children[0].textContent).toBe('🌐 1 search, 2 pages');
});

test('the memory switch is saved and sent, and what was remembered is shown', async () => {
  const memorySwitch = globalThis.document.getElementById('llm-memory-on');
  chat.syncLlmHeader();
  expect(memorySwitch.checked).toBe(false);
  memorySwitch.checked = true;
  memorySwitch.listeners.change[0]();
  expect(sent('/api/llm-chats/temp-1')).toEqual([{ system: 'S', model: 'g', memory: true }]);
  await ask('I have a dog');
  expect(sent('/temp-1/turn')[0].memory).toBe(true);
  streams[0].say({ type: 'done', text: 'Hi', stopped: false, memory: [{ op: 'add', id: 'm1', text: 'Has a dog' }] });
  const note = bubbles()[1].children.find(c => c.className === 'llm-steps');
  expect(note.children[0].textContent).toBe('🧠 Memory updated');
});
