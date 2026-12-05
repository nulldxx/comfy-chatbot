import { installFakeDom, FakeElement } from './helpers/fake_dom.js';
import { jest } from '@jest/globals';

installFakeDom();
const { makeCommandHandler } = await import('../../static/js/commands.js');
const { state, resetSettings, activeWorkflow } = await import('../../static/js/state.js');
const { messagesEl } = await import('../../static/js/dom.js');
const { registry } = await import('../../static/js/commands/index.js');
const { WORKFLOW_TYPES, listingUrl } = await import('../../static/js/workflow_types.js');

// The picker builds its buttons as markup, which the fake DOM doesn't parse: stand
// real elements in for the data-wf ones.
FakeElement.prototype.querySelectorAll = function querySelectorAll(selector) {
  if (selector !== '.sel-btn') return [];
  this.buttons ??= [...this.innerHTML.matchAll(/data-wf="([^"]*)"/g)].map(([, wf]) => {
    const button = new FakeElement('button');
    button.dataset.wf = wf;
    return button;
  });
  return this.buttons;
};

const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const bubbles = () => messagesEl.children.map(wrap => wrap.querySelector('.bubble'));
const lastBubble = () => bubbles().at(-1);
const descendants = el => el.children.flatMap(child => [child, ...descendants(child)]);
const buttonWith = (el, text) => descendants(el)
  .find(child => child.tagName === 'BUTTON' && child.innerHTML.includes(text));

const deps = { updateHeaderStatus: jest.fn() };
const { handleSlashCommand } = makeCommandHandler(deps);
const originalFetch = globalThis.fetch;
let requested;

beforeEach(() => {
  messagesEl.innerHTML = '';
  resetSettings(state);
  requested = [];
  globalThis.fetch = url => {
    requested.push(url);
    const body = url.startsWith('/api/workflow-variants/') ? { variants: ['int8', 'fp16'] } : ['alpha'];
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(body)) });
  };
});
afterAll(() => { globalThis.fetch = originalFetch; });

describe.each(WORKFLOW_TYPES.map(t => [t.command, t]))('%s', (command, type) => {
  test('sets the named workflow and its reset returns to the default', () => {
    handleSlashCommand(`${command} My/Flow`);
    expect(state[type.field]).toBe('My/Flow');
    expect(lastBubble().innerHTML).toContain(`${type.title} set to`);
    handleSlashCommand(`${command}-reset`);
    expect(state[type.field]).toBeNull();
    expect(activeWorkflow(type.kind)).toBe(`default-${type.kind}`);
    expect(lastBubble().innerHTML).toBe(`${type.title} reset to default.`);
  });

  test('the picker lists its kind and drills down to a model', async () => {
    handleSlashCommand(command);
    expect(messagesEl.children[0].querySelector('.bubble').innerHTML).toBe(command);
    const bubble = lastBubble();
    await settle();
    bubble.querySelectorAll('.sel-btn')[0].click();
    await settle();
    expect(requested).toEqual([listingUrl(type.kind), `/api/workflow-variants/${type.kind}/alpha`]);
    buttonWith(bubble, 'fp16').click();
    expect(state[type.field]).toBe('alpha@fp16');
    expect(bubble.innerHTML).toContain(`${type.title} set to`);
  });
});

test('the /workflows table drills down to a model too', async () => {
  handleSlashCommand('/workflows');
  const bubble = lastBubble();
  const type = WORKFLOW_TYPES.find(t => t.kind === 'upscaler');
  buttonWith(bubble, type.tableLabel).click();
  await settle();
  buttonWith(bubble, 'alpha').click();
  await settle();
  buttonWith(bubble, 'fp16').click();
  expect(requested).toEqual([listingUrl('upscaler'), '/api/workflow-variants/upscaler/alpha']);
  expect(state[type.field]).toBe('alpha@fp16');
});

test('every kind has both commands', () => {
  for (const { command } of WORKFLOW_TYPES) {
    expect(registry.get(command)).toBeDefined();
    expect(registry.get(`${command}-reset`)).toBeDefined();
  }
});
