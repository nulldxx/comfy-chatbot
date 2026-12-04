import { installFakeDom } from './helpers/fake_dom.js';
import { jest } from '@jest/globals';

installFakeDom();
const { makeCommandHandler } = await import('../../static/js/commands.js');
const { state } = await import('../../static/js/state.js');
const { messagesEl } = await import('../../static/js/dom.js');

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
