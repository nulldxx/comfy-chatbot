import { installFakeDom } from './helpers/fake_dom.js';
import { jest } from '@jest/globals';

installFakeDom();
const { makeCommandHandler } = await import('../../static/js/commands.js');
const { state, sequenceLlmPayload, pickedBasaltModel } = await import('../../static/js/state.js');
const { messagesEl } = await import('../../static/js/dom.js');
const { registry } = await import('../../static/js/commands/index.js');
const { createRegistry } = await import('../../static/js/commands/registry.js');
const { SETTINGS_MENU } = await import('../../static/js/commands/session.js');
const { SLASH_COMMANDS } = await import('../../static/js/autocomplete.js');
const { sendLlmChat } = await import('../../static/js/commands/llm.js');
const await_utils = await import('../../static/js/utils.js');
const { escapeHtml } = await_utils;

// What each chat bubble says, in order, as [role, html].
const transcript = () => messagesEl.children.map(wrap => [
  wrap.className.replace('message ', ''),
  wrap.querySelector('.bubble').innerHTML,
]);
const lastReply = () => transcript().at(-1)[1];

function makeHandler(overrides = {}) {
  const deps = {
    updateHeaderStatus: jest.fn(),
    runBatchJob: jest.fn(() => Promise.resolve(true)),
    runUpscale: jest.fn(() => Promise.resolve(true)),
    runVideoUpscale: jest.fn(() => Promise.resolve(true)),
    ...overrides,
  };
  return { deps, ...makeCommandHandler(deps) };
}

beforeEach(() => {
  messagesEl.innerHTML = '';
  state.iterations = 1;
  state.sessionImages.length = 0;
  state.currentWorkflow = null;
  state.faceSuperN = 1;
});

describe('slash command dispatch', () => {
  test('runs the named command with its argument', () => {
    makeHandler().handleSlashCommand('/iterations 8');
    expect(state.iterations).toBe(8);
    expect(lastReply()).toContain('8');
  });

  test('matches the command name case-insensitively', () => {
    makeHandler().handleSlashCommand('/ITERATIONS 5');
    expect(state.iterations).toBe(5);
  });

  test('keeps the case of the argument and ignores surrounding space', () => {
    const { handleSlashCommand, deps } = makeHandler();
    handleSlashCommand('/t2i-workflow   MyFlow  ');
    expect(state.currentWorkflow).toBe('MyFlow');
    expect(deps.updateHeaderStatus).toHaveBeenCalled();
  });

  test('a command whose name prefixes another is not confused with it', () => {
    const { handleSlashCommand } = makeHandler();
    handleSlashCommand('/face-detail-super 4');
    expect(state.faceSuperN).toBe(4);
    handleSlashCommand('/face-detail');
    expect(lastReply()).toContain('No image from this session to face-detail');
    expect(state.faceSuperN).toBe(4);
  });

  test.each(['/nope', '/iterationsx 3', '/constructor', '/__proto__'])('%s is unknown', raw => {
    makeHandler().handleSlashCommand(raw);
    expect(lastReply()).toContain('Unknown command');
    expect(state.iterations).toBe(1);
  });

  test('echoes the input of an unknown command and escapes it', () => {
    makeHandler().handleSlashCommand('/<b>');
    expect(transcript()[0]).toEqual(['user', '/&lt;b&gt;']);
    expect(lastReply()).toContain('&lt;b&gt;');
  });

  test('/multi-prompt takes one prompt per line', () => {
    const { handleSlashCommand, deps } = makeHandler();
    handleSlashCommand('/multi-prompt\na cat\n\n a dog ');
    expect(deps.runBatchJob.mock.calls[0][0].map(s => s.prompt)).toEqual(['a cat', 'a dog']);
  });

  test('returns the promise a macro awaits', async () => {
    let release;
    const { handleSlashCommand } = makeHandler({
      runUpscale: jest.fn(() => new Promise(resolve => { release = resolve; })),
    });
    state.sessionImages.push('/images/a.png');
    let finished = false;
    const done = handleSlashCommand('/upscale').then(() => { finished = true; });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(finished).toBe(false);
    release();
    await done;
    expect(finished).toBe(true);
  });
});

describe('command registry', () => {
  const entry = { name: '/x', usage: '/x <n>', summary: 's', args: ' ', help: 'h', run() {} };

  test.each([
    ['a duplicate name', [entry, entry], 'duplicate'],
    ['a name that is not lower case', [{ ...entry, name: '/X', usage: '/X' }], 'bad command name'],
    ['usage for another command', [{ ...entry, usage: '/y' }], 'usage'],
    ['a missing description', [{ ...entry, help: '' }], 'missing description'],
    ['no handler', [{ ...entry, run: undefined }], 'missing run'],
  ])('rejects %s', (_what, entries, message) => {
    expect(() => createRegistry(entries)).toThrow(message);
  });

  test('autocomplete offers exactly the registered commands', () => {
    expect(SLASH_COMMANDS.map(c => c.cmd)).toEqual(registry.list.map(c => c.name));
  });

  test('/help lists every registered command', () => {
    makeHandler().handleSlashCommand('/help');
    const html = lastReply();
    for (const { usage } of registry.list) expect(html).toContain(`<code>${escapeHtml(usage)}</code>`);
  });

  test('/help filters by word', () => {
    makeHandler().handleSlashCommand('/help seed');
    // The filter word is highlighted, which splits it up in the markup.
    const text = lastReply().replace(/<[^>]*>/g, '');
    expect(text).toContain('/getseed-reset');
    expect(text).not.toContain('/privacy');
  });

  test('every /settings menu item is a registered command', () => {
    const missing = SETTINGS_MENU.flatMap(s => s.items).filter(i => !registry.get(i.cmd));
    expect(missing).toEqual([]);
  });
});

describe('/video-upscale', () => {
  test('takes the newest video, past later images', async () => {
    const { handleSlashCommand, deps } = makeHandler();
    state.sessionImages.push('/images/a.mp4', '/images/b.webm', '/images/c.png');
    await expect(handleSlashCommand('/video-upscale')).resolves.toBe(true);
    expect(deps.runVideoUpscale).toHaveBeenCalledWith('/images/b.webm');
  });

  test('says so when there is no video', () => {
    const { handleSlashCommand, deps } = makeHandler();
    state.sessionImages.push('/images/c.png');
    handleSlashCommand('/video-upscale');
    expect(lastReply()).toContain('No video from this session');
    expect(deps.runVideoUpscale).not.toHaveBeenCalled();
  });

  test('settings flags change the state; a bad one does not', () => {
    const { handleSlashCommand } = makeHandler();
    handleSlashCommand('/video-upscale-settings -reset -model iris');
    expect(state.videoUpscale.model).toBe('iris');
    handleSlashCommand('/video-upscale-settings -model nyx -size x');
    expect(state.videoUpscale.model).toBe('iris');
    expect(lastReply()).toContain('nothing changed');
  });
});

describe('echoing the input', () => {
  // Several commands once showed the typed line twice.
  test.each(registry.list.map(c => c.name))('%s echoes it at most once', name => {
    const originalFetch = globalThis.fetch;
    // The echo is synchronous, so nothing needs to come back from the server.
    globalThis.fetch = () => new Promise(() => {});
    try {
      for (const raw of [name, `${name} x`]) {
        messagesEl.innerHTML = '';
        const deps = new Proxy({}, { get: () => () => Promise.resolve(true) });
        makeCommandHandler(deps).handleSlashCommand(raw);
        const echoes = transcript().filter(([role, html]) => role === 'user' && html === raw);
        expect(echoes.length).toBeLessThanOrEqual(1);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('/video-settings flags', () => {
  const { DEFAULT_VIDEO_SETTINGS } = await_utils;
  beforeEach(() => {
    state.currentVideoSettings = { ...DEFAULT_VIDEO_SETTINGS };
    state.videoLock = 'fps';
    state.currentVideoSteps = 8;
  });

  test('a flag changes just that value, with no panel, and prints the macro line', () => {
    makeHandler().handleSlashCommand('/video-settings -steps 25');
    expect(state.currentVideoSteps).toBe(25);
    expect(state.currentVideoSettings).toEqual(DEFAULT_VIDEO_SETTINGS);
    const html = transcript().map(([, h]) => h).join('\n');
    expect(html).not.toContain('Apply');
    expect(lastReply()).toContain('Macro:');
    expect(lastReply()).toContain('-steps 25');
  });

  test('a bad flag changes nothing', () => {
    makeHandler().handleSlashCommand('/video-settings -steps 25 -bogus on');
    expect(state.currentVideoSteps).toBe(8);
    expect(lastReply()).toContain('unknown flag -bogus');
    expect(lastReply()).toContain('nothing changed');
  });

  test('with no flags it still opens the panel', () => {
    makeHandler().handleSlashCommand('/video-settings');
    expect(lastReply()).toContain('Video settings');
    expect(lastReply()).not.toContain('Macro:');
  });
});

describe('/image-settings flags', () => {
  beforeEach(() => {
    state.currentResolution = null;
    state.currentGenerationSteps = null;
  });

  test('a flag changes just that value, with no panel, and prints the macro line', () => {
    makeHandler().handleSlashCommand('/image-settings -steps 30');
    expect(state.currentGenerationSteps).toBe(30);
    expect(state.currentResolution).toBeNull();
    expect(transcript().map(([, h]) => h).join('\n')).not.toContain('Apply');
    expect(lastReply()).toContain('/image-settings -size default -steps 30');
  });

  test('a bad flag changes nothing', () => {
    makeHandler().handleSlashCommand('/image-settings -size 800x600 -nope 1');
    expect(state.currentResolution).toBeNull();
    expect(lastReply()).toContain('nothing changed');
  });

  test('with no flags it still opens the panel', () => {
    makeHandler().handleSlashCommand('/image-settings');
    expect(lastReply()).toContain('Image settings');
    expect(lastReply()).not.toContain('Macro:');
  });
});

describe('/llm', () => {
  let streams;
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  const ask = async (raw, event) => {
    const done = makeHandler().handleSlashCommand(raw);
    await flush();
    streams[0].onmessage({ data: JSON.stringify(event) });
    await done;
    return messagesEl.children.at(-1).querySelector('.bubble');
  };

  beforeEach(() => {
    streams = [];
    globalThis.CustomEvent = class { constructor(type) { this.type = type; } };
    globalThis.EventSource = class { constructor() { streams.push(this); } close() {} };
    globalThis.fetch = jest.fn(() => Promise.resolve({
      ok: true, status: 200, text: () => Promise.resolve('{"job_id":"j"}') }));
  });
  afterEach(() => {
    delete globalThis.fetch;
    delete globalThis.EventSource;
  });

  test('posts the prompt and shows the answer, escaped', async () => {
    const bubble = await ask('/llm hello there', { type: 'done', text: '<b>hi</b>\nyou' });
    const [url, init] = globalThis.fetch.mock.calls[0];
    expect(url).toBe('/api/llm');
    expect(JSON.parse(init.body)).toEqual({ prompt: 'hello there' });
    expect(bubble.querySelector('.llm-reply').innerHTML).toBe('&lt;b&gt;hi&lt;/b&gt;\nyou');
    expect(bubble.dataset.llmReply).toBe('<b>hi</b>\nyou');
  });

  test('shows a failure and keeps no reply', async () => {
    const bubble = await ask('/llm hello', { type: 'error', message: 'no such model' });
    expect(bubble.innerHTML).toContain('LLM failed: no such model');
    expect(bubble.dataset.llmReply).toBeUndefined();
  });

  test('-image, first or last, sends the newest session image', async () => {
    state.sessionImages.push('/images/a.png', '/images/b.png');
    const cases = [
      ['/llm -image what is this?', 'what is this?', '/images/b.png'],
      ['/llm what is this? -image', 'what is this?', '/images/b.png'],
      ['/llm what does -image do?', 'what does -image do?', undefined],
      ['/llm -images are what?', '-images are what?', undefined],
    ];
    for (const [raw, prompt, image] of cases) {
      streams.length = 0;
      await ask(raw, { type: 'done', text: 'ok' });
      const body = JSON.parse(globalThis.fetch.mock.calls.at(-1)[1].body);
      expect([body.prompt, body.image]).toEqual([prompt, image]);
    }
    state.sessionImages.length = 0;
  });

  test('-image needs a still image and a prompt', () => {
    const { handleSlashCommand } = makeHandler();
    handleSlashCommand('/llm -image hello');
    expect(lastReply()).toContain('No image from this session');
    state.sessionImages.push('/images/a.png', '/images/b.mp4');
    handleSlashCommand('/llm -image hello');
    expect(lastReply()).toContain('is a video');
    handleSlashCommand('/llm -image');
    expect(lastReply()).toContain('Provide a prompt');
    expect(globalThis.fetch).not.toHaveBeenCalled();
    state.sessionImages.length = 0;
  });

  test('needs a prompt', () => {
    makeHandler().handleSlashCommand('/llm -image');
    expect(lastReply()).toContain('Provide a prompt');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe('/llm-chat', () => {
  let streams;
  let onReply;
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  const lastBody = () => JSON.parse(globalThis.fetch.mock.calls.at(-1)[1].body);
  const say = async (text, event) => {
    const done = sendLlmChat(text);
    await flush();
    onReply?.();
    streams.at(-1).onmessage({ data: JSON.stringify(event) });
    await done;
  };
  const answer = text => ({ type: 'done', text, messages: [{ role: 'assistant', content: text }] });

  beforeEach(() => {
    streams = [];
    onReply = null;
    state.llmChat = null;
    globalThis.CustomEvent = class { constructor(type) { this.type = type; } };
    globalThis.EventSource = class { constructor() { streams.push(this); } close() {} };
    globalThis.fetch = jest.fn(() => Promise.resolve({
      ok: true, status: 200, text: () => Promise.resolve('{"job_id":"j"}') }));
  });
  afterEach(() => {
    state.llmChat = null;
    delete globalThis.fetch;
    delete globalThis.EventSource;
  });

  test('each turn sends the system prompt and everything said so far', async () => {
    const { handleSlashCommand, deps } = makeHandler();
    handleSlashCommand('/llm-chat You are  a pirate');
    expect(deps.updateHeaderStatus).toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();

    await say('I am Ann', answer('Ahoy Ann'));
    expect(globalThis.fetch.mock.calls[0][0]).toBe('/api/llm-chat');
    expect(lastBody()).toMatchObject({
      system: 'You are  a pirate', messages: [{ role: 'user', content: 'I am Ann' }] });
    await say('who am I?', answer('Ann'));
    expect(lastBody().messages).toEqual([
      { role: 'user', content: 'I am Ann' },
      { role: 'assistant', content: 'Ahoy Ann' },
      { role: 'user', content: 'who am I?' },
    ]);
    expect(state.llmChat.messages).toHaveLength(4);
  });

  test('a failed or cancelled turn stays out of the context', async () => {
    makeHandler().handleSlashCommand('/llm-chat x');
    await say('one', { type: 'error', message: 'boom' });
    expect(lastReply()).toContain('LLM failed: boom');
    await say('two', { type: 'cancelled' });
    expect(state.llmChat.messages).toEqual([]);
  });

  test('an answer goes to the conversation it was asked in', async () => {
    const { handleSlashCommand } = makeHandler();
    handleSlashCommand('/llm-chat a');
    const first = state.llmChat;
    onReply = () => handleSlashCommand('/llm-chat b');
    await say('hi', answer('yo'));
    expect(first.messages).toHaveLength(2);
    expect(state.llmChat).toEqual({ system: 'b', messages: [] });
  });

  test('bare, it opens with no system prompt, then only describes the open chat', () => {
    const { handleSlashCommand } = makeHandler();
    handleSlashCommand('/llm-chat');
    expect(state.llmChat).toEqual({ system: '', messages: [] });
    handleSlashCommand('/llm-chat a<b');
    const chat = state.llmChat;
    handleSlashCommand('/llm-chat');
    expect(state.llmChat).toBe(chat);
    expect(lastReply()).toContain('a&lt;b');
  });

  test('/quit ends it', () => {
    const { handleSlashCommand } = makeHandler();
    handleSlashCommand('/quit');
    expect(lastReply()).toContain('No LLM chat is open');
    handleSlashCommand('/llm-chat x');
    handleSlashCommand('/quit');
    expect(state.llmChat).toBeNull();
  });

  test('a new chat closes it', () => {
    const { handleSlashCommand, newChat } = makeHandler({
      detachActiveSequenceRun: jest.fn(), newTempSessionName: () => 'temp-x' });
    handleSlashCommand('/llm-chat x');
    newChat();
    expect(state.llmChat).toBeNull();
  });
});

describe('the /llm picker', () => {
  const reply = (body, status = 200) => {
    globalThis.fetch = jest.fn(() => Promise.resolve({
      ok: status < 400, status, text: () => Promise.resolve(JSON.stringify(body)) }));
  };
  const open = async () => {
    const { handleSlashCommand, deps } = makeHandler();
    await handleSlashCommand('/llm');
    const bubble = messagesEl.children.at(-1).querySelector('.bubble');
    return { deps, bubble, buttons: bubble.querySelector('.sel-list').children };
  };

  afterEach(() => {
    state.sequenceLlm = null;
    state.currentServer = null;
    delete globalThis.fetch;
  });

  test('lists the default first and Grok last', async () => {
    reply({ models: ['a<b', 'gemma4-x'], default: 'gemma4-x', running: true });
    state.currentServer = { name: 'box', address: 'box:1', os: 'unix' };
    const { buttons } = await open();
    expect(globalThis.fetch.mock.calls[0][0])
      .toBe('/api/llm-models?server=box%3A1');
    expect(buttons).toHaveLength(3);
    expect(buttons[0].innerHTML).toMatch(/^gemma4-x.*\(default\).*✓/);
    expect(buttons[1].innerHTML).toBe('a&lt;b');
    expect(buttons[2].innerHTML).toMatch(/^Grok.*deprecated/);
    expect(buttons[2].innerHTML).not.toContain('✓');
  });

  test('picks a model, then the default again', async () => {
    reply({ models: ['gemma4-x', 'qwen:7b'], default: 'gemma4-x', running: true });
    const first = await open();
    first.buttons[1].click();
    expect(state.sequenceLlm).toBe('qwen:7b');
    expect(sequenceLlmPayload()).toEqual({ llm: { model: 'qwen:7b' } });
    expect(first.deps.updateHeaderStatus).toHaveBeenCalled();
    expect(first.bubble.innerHTML).toContain('LLM set to');

    const second = await open();
    expect(second.buttons[1].innerHTML).toContain('✓');
    second.buttons[0].click();
    expect(state.sequenceLlm).toBeNull();
    expect(sequenceLlmPayload()).toEqual({});
    expect(second.bubble.innerHTML).toContain('gemma4-x');
  });

  test('switches to Grok only once confirmed', async () => {
    reply({ models: ['gemma4-x'], default: 'gemma4-x', running: true });
    const { bubble, buttons } = await open();
    buttons[1].click();
    expect(state.sequenceLlm).toBeNull();
    expect(bubble.innerHTML).toContain('Switch this chat to Grok?');

    await bubble.querySelector('.llm-basalt').children[1].click();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0));
    expect(state.sequenceLlm).toBeNull();

    bubble.querySelector('.sel-list').children[1].click();
    bubble.querySelector('.llm-basalt').children[0].click();
    expect(state.sequenceLlm).toBe('grok');
    expect(sequenceLlmPayload()).toEqual({ llm: { model: 'grok' } });
    expect(pickedBasaltModel()).toBeNull();

    const again = await open();
    expect(again.buttons[1].innerHTML).toMatch(/^Grok.*✓/);
  });

  test('still offers the default, the current model and Grok when they cannot be listed', async () => {
    reply({ error: 'box is <down>' }, 502);
    state.sequenceLlm = 'old:1';
    const { bubble, buttons } = await open();
    expect(buttons).toHaveLength(3);
    expect(buttons[1].innerHTML).toMatch(/old:1.*not listed.*✓/);
    expect(bubble.children.at(-1).innerHTML).toContain('box is &lt;down&gt;');
    buttons[0].click();
    expect(state.sequenceLlm).toBeNull();
  });

  test('with Basalt down, offers its last list and starts it only when asked', async () => {
    reply({ models: ['old'], default: 'old', running: false });
    const { bubble, buttons } = await open();
    expect(buttons).toHaveLength(2);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const row = bubble.querySelector('.llm-basalt');
    expect(row.children[0].textContent).toContain('last known list');

    reply({ models: ['new', 'old'], default: 'new', running: true });
    row.children[1].click();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0));
    const [url, init] = globalThis.fetch.mock.calls[0];
    expect(url).toBe('/api/server-power');
    expect(JSON.parse(init.body)).toMatchObject({ engine: 'basalt', action: 'start' });
    expect(bubble.querySelector('.sel-list').children).toHaveLength(3);
  });

  test('a refused start says why and keeps the list', async () => {
    reply({ models: ['old'], default: 'old', running: false });
    const { bubble } = await open();
    reply({ error: 'ComfyUI is <busy>' }, 409);
    bubble.querySelector('.llm-basalt').children[1].click();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0));
    expect(bubble.children.at(-1).innerHTML).toContain('ComfyUI is &lt;busy&gt;');
    expect(bubble.querySelector('.sel-list').children).toHaveLength(2);
  });

  test('/llm and /video-story send the model', async () => {
    globalThis.fetch = jest.fn(() => Promise.resolve({
      ok: false, status: 400, text: () => Promise.resolve('{"error":"stop"}') }));
    state.sequenceLlm = 'm:1';
    const { handleSlashCommand } = makeHandler();
    await handleSlashCommand('/llm hello');
    await handleSlashCommand('/video-story a lake');
    state.sequenceLlm = 'grok';
    await handleSlashCommand('/llm hello');
    const bodies = globalThis.fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    delete globalThis.fetch;
    expect(bodies[0].model).toBe('m:1');
    expect(bodies[1].llm.model).toBe('m:1');
    expect(bodies[2].model).toBeUndefined();      // Grok never answers /llm
  });
});

describe('the default macro', () => {
  const url = '/images/a.png';

  beforeEach(() => {
    state.MACROS = { warmup: ['/iterations 6'] };
    state.defaultMacro = null;
  });

  test('🤖 with none set reports an error and runs nothing', async () => {
    await makeHandler().runDefaultMacroOnImage(url);
    expect(transcript()).toHaveLength(1);
    expect(lastReply()).toContain('No default macro set');
    expect(state.iterations).toBe(1);
  });

  test('🤖 runs the macro this chat chose', async () => {
    const { handleSlashCommand, runDefaultMacroOnImage } = makeHandler();
    handleSlashCommand('/macro-set-default #warmup');
    expect(state.defaultMacro).toBe('warmup');
    await runDefaultMacroOnImage(url);
    expect(state.iterations).toBe(6);
  });

  test('🤖 on a macro that has been deleted reports it and clears the choice', async () => {
    state.defaultMacro = 'gone';
    await makeHandler().runDefaultMacroOnImage(url);
    expect(lastReply()).toContain('no longer exists');
    expect(state.defaultMacro).toBeNull();
  });
});
