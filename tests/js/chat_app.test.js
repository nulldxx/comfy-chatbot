import { installFakeDom } from './helpers/fake_dom.js';
import { jest } from '@jest/globals';

const document = installFakeDom();
document.addEventListener = jest.fn();
globalThis.window.location.pathname = '/chat';
globalThis.window.matchMedia = () => ({ matches: false });
globalThis.fetch = jest.fn(async url => ({
  ok: true, status: 200,
  text: async () => JSON.stringify(url === '/api/storage-status' ? { ready: true } : []),
}));
const { state } = await import('../../static/js/state.js');
await import('../../static/js/chat_app.js');
const { chatToReopen } = await import('../../static/js/chat_page.js');
const { api } = await import('../../static/js/api.js');
const { fitWithin, preparePhoto } = await import('../../static/js/photo.js');

test('the page opens on a new LLM chat', () => {
  expect(state.chatKind).toBe('llm');
  expect(state.recordingName).toMatch(/^temp-/);
});

test('the chat to reopen: one being answered, else the newest if recent', () => {
  const now = Date.parse('2026-01-01T12:00:00');
  const at = (name, time, more) => ({ name, kind: 'llm', saved_at: `2026-01-01T${time}:00`, ...more });
  const image = { name: 'i', kind: 'image', saved_at: '2026-01-01T11:59:00' };
  expect(chatToReopen([image, at('a', '11:45'), at('b', '11:40')], now).name).toBe('a');
  expect(chatToReopen([at('a', '11:45'), at('b', '09:00', { answering: true })], now).name).toBe('b');
  expect(chatToReopen([image, at('a', '11:00')], now)).toBeUndefined();
  expect(chatToReopen([], now)).toBeUndefined();
});

test('an expired session comes back to the app', async () => {
  globalThis.fetch = async () => ({ redirected: true, url: 'http://h/login' });
  await expect(api('/x')).rejects.toThrow('Session expired');
  expect(globalThis.window.location.href).toBe('/chat');
});

test('photos are scaled down, never up', () => {
  expect(fitWithin(4032, 3024)).toEqual({ width: 2048, height: 1536 });
  expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
});

test('a photo that cannot be read here is sent as it is', async () => {
  const file = { name: 'a.heic', type: 'image/heic' };
  expect(await preparePhoto(file)).toBe(file);
});
