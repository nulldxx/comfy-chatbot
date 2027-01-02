import { installFakeDom } from './helpers/fake_dom.js';
import { jest } from '@jest/globals';

const document = installFakeDom();
const listeners = {};
document.addEventListener = (type, fn) => { (listeners[type] ??= []).push(fn); };
document.activeElement = null;
globalThis.window.location.pathname = '/desktop';
globalThis.window.addEventListener = jest.fn();
globalThis.window.matchMedia = () => ({ matches: true, addEventListener() {} });
globalThis.EventSource = class { close() {} };
globalThis.fetch = jest.fn(async url => ({
  ok: true, status: 200,
  text: async () => JSON.stringify(
    url === '/api/storage-status' ? { ready: true }
      : url === '/api/upload-reference' ? { url: '/references-file/a.png' }
        : url === '/api/llm-models' ? { models: [], running: false } : []),
}));
const { state } = await import('../../static/js/state.js');
await import('../../static/js/desktop_app.js');
const { api } = await import('../../static/js/api.js');

const input = document.getElementById('prompt-input');
const called = url => globalThis.fetch.mock.calls.filter(([u]) => String(u).includes(url)).length;
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const event = props => ({ preventDefault: jest.fn(), ...props });
const press = (target, props) => {
  const e = event(props);
  target.forEach(fn => fn(e));
  return e;
};

test('the page opens on a new LLM chat', () => {
  expect(state.chatKind).toBe('llm');
  expect(state.recordingName).toMatch(/^temp-/);
});

test('Enter sends; with Shift, or while composing, it does not', async () => {
  input.value = 'hello';
  for (const props of [{ shiftKey: true }, { isComposing: true }]) {
    expect(press(input.listeners.keydown, { key: 'Enter', ...props }).preventDefault).not.toHaveBeenCalled();
  }
  await settle();
  expect(called('/turn')).toBe(0);
  expect(press(input.listeners.keydown, { key: 'Enter' }).preventDefault).toHaveBeenCalled();
  await settle();
  expect(called('/turn')).toBe(1);
});

test('only its own shortcuts are taken', () => {
  const taken = props => press(listeners.keydown, props).preventDefault.mock.calls.length > 0;
  expect(taken({ key: 'k', ctrlKey: true })).toBe(true);
  expect(taken({ key: 'N', metaKey: true })).toBe(true);
  expect(taken({ key: 'n' })).toBe(false);
  expect(taken({ key: 'c', ctrlKey: true })).toBe(false);
  expect(taken({ key: 'k', ctrlKey: true, shiftKey: true })).toBe(false);
});

test('dropped files are attached, and dragged text is left alone', async () => {
  const text = press(listeners.drop, { dataTransfer: { types: ['text/plain'], files: [] } });
  expect(text.preventDefault).not.toHaveBeenCalled();
  const before = called('/api/upload-reference');
  globalThis.FormData = class { append() {} };
  press(listeners.drop, { dataTransfer: { types: ['Files'], files: [{ name: 'a.png', type: 'image/png' }] } });
  await settle();
  expect(called('/api/upload-reference')).toBe(before + 1);
});

test('an expired session comes back to this page', async () => {
  globalThis.fetch = async () => ({ redirected: true, url: 'http://h/login' });
  await expect(api('/x')).rejects.toThrow('Session expired');
  expect(globalThis.window.location.href).toBe('/desktop');
});
