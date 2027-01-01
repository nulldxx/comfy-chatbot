import { installFakeDom } from './helpers/fake_dom.js';
import { jest } from '@jest/globals';

const document = installFakeDom();
const { memoryNote, showMemoryPanel } = await import('../../static/js/memory.js');

const byId = id => document.getElementById(id);
const reply = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const calls = method => globalThis.fetch.mock.calls.filter(([, init]) => init && init.method === method)
  .map(([url, init]) => [url, init.body && JSON.parse(init.body)]);
const rows = () => byId('llm-memory-list').children;
let refuse;

beforeEach(async () => {
  refuse = null;
  globalThis.fetch = jest.fn(async (url, init) => {
    if (init && init.method && init.method !== 'GET') return refuse || reply({ ok: true });
    return reply({ max_chars: 300, memories: [
      { id: 'a', text: 'Has a cat', updated: '2027-01-01T10:00:00' },
      { id: 'b', text: 'Has a dog', updated: '2027-01-01T11:00:00' }] });
  });
  showMemoryPanel(true);
  await settle();
});

test('memories are listed newest first, and edited and deleted only as shown', async () => {
  expect(rows().map(row => row.children[0].value)).toEqual(['Has a dog', 'Has a cat']);
  const [text, remove] = rows()[1].children;
  text.value = ' Has two cats ';
  text.listeners.change[0]();
  remove.click();
  await settle();
  expect(calls('PUT')).toEqual([['/api/memories/a', { text: 'Has two cats', was: 'Has a cat' }]]);
  expect(calls('DELETE')).toEqual([['/api/memories/a', { was: 'Has a cat' }]]);
});

test('an emptied memory is put back rather than saved', () => {
  const [text] = rows()[0].children;
  text.value = ' ';
  text.listeners.change[0]();
  expect(text.value).toBe('Has a dog');
  expect(calls('PUT')).toEqual([]);
});

test('a refused addition stays in the box', async () => {
  refuse = reply({ error: 'Memory is full' }, 409);
  byId('llm-memory-new').value = 'Likes tea';
  byId('llm-memory-add').click();
  await settle();
  expect(byId('llm-memory-status').textContent).toBe('⚠ Memory is full');
  expect(byId('llm-memory-new').value).toBe('Likes tea');
  refuse = null;
  byId('llm-memory-add').click();
  await settle();
  expect(byId('llm-memory-new').value).toBe('');
});

test('deleting everything takes two clicks', async () => {
  byId('llm-memory-clear').click();
  expect(calls('DELETE')).toEqual([]);
  byId('llm-memory-clear').click();
  await settle();
  expect(calls('DELETE')).toEqual([['/api/memories', undefined]]);
});

test('each change under an answer can be undone', async () => {
  const note = memoryNote([
    { op: 'add', id: 'a', text: '<b>A</b>' },
    { op: 'update', id: 'b', text: 'new', before: 'old' },
    { op: 'remove', id: 'c', text: 'gone' }]);
  const lines = note.children[1].children;
  expect(lines[0].children[0].textContent).toBe('Remembered: <b>A</b> ');
  lines.forEach(line => line.children[1].click());
  await settle();
  expect(calls('DELETE')).toEqual([['/api/memories/a', { was: '<b>A</b>' }]]);
  expect(calls('PUT')).toEqual([['/api/memories/b', { text: 'old', was: 'new' }]]);
  expect(calls('POST')).toEqual([['/api/memories', { text: 'gone' }]]);
  expect(lines[0].children[1].textContent).toBe('Undone');

  refuse = reply({ error: 'That memory has changed since' }, 409);
  const [line] = memoryNote([{ op: 'add', id: 'a', text: 'A' }]).children[1].children;
  line.children[1].click();
  await settle();
  expect(line.children[0].textContent).toContain('changed since');
  expect(line.children[1].disabled).toBe(true);
});
