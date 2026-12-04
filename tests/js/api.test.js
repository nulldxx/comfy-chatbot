import { jest } from '@jest/globals';
import {
  ApiError, api, apiBlob, apiFetch, cancelJob, isStorageLocked, streamJob,
} from '../../static/js/api.js';

const originals = { fetch: globalThis.fetch, EventSource: globalThis.EventSource, window: globalThis.window };
afterEach(() => Object.assign(globalThis, originals));

function response(body, { status = 200, redirected = false, url = 'http://box/api/x' } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300, status, redirected, url,
    text: () => Promise.resolve(text),
    blob: () => Promise.resolve(`blob:${text}`),
  };
}

function serve(body, opts) {
  globalThis.fetch = jest.fn(() => Promise.resolve(response(body, opts)));
  return globalThis.fetch;
}

const failureOf = promise => promise.then(() => { throw new Error('resolved'); }, e => e);

describe('apiFetch', () => {
  test('passes a plain request through', async () => {
    const fetch = serve({});
    await apiFetch('/api/x', { method: 'DELETE' });
    expect(fetch).toHaveBeenCalledWith('/api/x', { method: 'DELETE' });
  });

  test('sends json as a POST', async () => {
    const fetch = serve({});
    await apiFetch('/api/x', { json: { a: 1 } });
    expect(fetch).toHaveBeenCalledWith('/api/x', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}',
    });
  });

  test('keeps a given method', async () => {
    const fetch = serve({});
    await apiFetch('/api/x', { method: 'PUT', json: {} });
    expect(fetch.mock.calls[0][1].method).toBe('PUT');
  });

  test('a redirect to /login leaves for the login page', async () => {
    globalThis.window = { location: { href: '/' } };
    serve('<html>', { redirected: true, url: 'http://box/login' });
    const err = await failureOf(apiFetch('/api/x'));
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(401);
    expect(globalThis.window.location.href).toBe('/login');
  });
});

describe('api', () => {
  test.each([[{ key: 'value' }], [[1, 2, 3]]])('resolves to the body %j', async body => {
    serve(body);
    await expect(api('/api/x')).resolves.toEqual(body);
  });

  test('throws the server error with its status and body', async () => {
    serve({ error: 'Prompts changed elsewhere', revision: 'r2' }, { status: 409 });
    const err = await failureOf(api('/api/x'));
    expect(err).toMatchObject({ message: 'Prompts changed elsewhere', status: 409, data: { revision: 'r2' } });
  });

  test('throws on a 2xx body carrying error, unless told it is expected', async () => {
    serve({ error: 'nope' });
    await expect(api('/api/x')).rejects.toThrow('nope');
    await expect(api('/api/x', { errorInBody: true })).resolves.toEqual({ error: 'nope' });
  });

  test('errorInBody does not excuse a failed status', async () => {
    serve({ error: 'nope' }, { status: 500 });
    await expect(api('/api/x', { errorInBody: true })).rejects.toThrow('nope');
  });

  test('uses the fallback when the server gives no message', async () => {
    serve({}, { status: 500 });
    await expect(api('/api/x', { fallback: 'Archive failed' })).rejects.toThrow('Archive failed');
    await expect(api('/api/x')).rejects.toThrow('Request failed (HTTP 500)');
  });

  test('describes a non-JSON 2xx body, with a snippet', async () => {
    serve('<html>timeout</html>');
    await expect(api('/api/x')).rejects.toThrow('Server returned a non-JSON response: <html>timeout');
  });

  test('describes a non-JSON failure, keeping the status', async () => {
    serve('Not Found', { status: 404 });
    const err = await failureOf(api('/api/x'));
    expect(err.message).toBe('Request failed (HTTP 404): Not Found');
    expect(err.status).toBe(404);
  });

  test('adds no snippet for an empty body, and truncates a long one', async () => {
    serve('', { status: 500 });
    await expect(api('/api/x')).rejects.toThrow(/^Request failed \(HTTP 500\)$/);
    serve('x'.repeat(200));
    const err = await failureOf(api('/api/x'));
    expect(err.message.split(': ')[1]).toHaveLength(120);
  });

  test('a 401 is an ordinary error, not a trip to the login page', async () => {
    globalThis.window = { location: { href: '/' } };
    serve({ ok: false, error: 'Current password is incorrect' }, { status: 401 });
    await expect(api('/api/change-password')).rejects.toThrow('Current password is incorrect');
    expect(globalThis.window.location.href).toBe('/');
  });

  test('marks a 503 as locked storage', async () => {
    serve({ error: 'Storage is unlocking' }, { status: 503 });
    expect(isStorageLocked(await failureOf(api('/api/x')))).toBe(true);
    expect(isStorageLocked(new TypeError('offline'))).toBe(false);
  });

  test('lets a network failure through as it is', async () => {
    globalThis.fetch = () => Promise.reject(new TypeError('offline'));
    await expect(api('/api/x')).rejects.toThrow(TypeError);
  });
});

describe('apiBlob', () => {
  test('resolves to the blob and response', async () => {
    serve('zip');
    const { blob, response: r } = await apiBlob('/api/x');
    expect(blob).toBe('blob:zip');
    expect(r.status).toBe(200);
  });

  test('throws the server error', async () => {
    serve({ error: 'locked' }, { status: 503 });
    await expect(apiBlob('/api/x')).rejects.toThrow('locked');
  });
});

describe('cancelJob', () => {
  test('posts the cancel and never rejects', async () => {
    const fetch = serve({ error: 'Job not found' }, { status: 404 });
    await expect(cancelJob('a b')).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledWith('/api/cancel/a%20b', { method: 'POST' });
  });
});

describe('streamJob', () => {
  let source;
  beforeEach(() => {
    globalThis.EventSource = class {
      constructor(url) {
        this.url = url;
        this.close = jest.fn();
        source = this;
      }
    };
  });
  const emit = msg => source.onmessage({ data: JSON.stringify(msg) });

  test('watches the job and dispatches on type', () => {
    const seen = [];
    streamJob('j1', { progress: m => seen.push(m.message), tick: () => seen.push('tick') });
    expect(source.url).toBe('/api/progress/j1');
    emit({ type: 'progress', message: 'one' });
    emit({ type: 'tick' });
    emit({ type: 'ping' });
    emit({ type: 'toString' });
    expect(seen).toEqual(['one', 'tick']);
    expect(source.close).not.toHaveBeenCalled();
  });

  test('delivers replayed events in order around caught_up', () => {
    const seen = [];
    let live = false;
    streamJob('j1', {
      caught_up: () => { live = true; },
      shot: m => seen.push([m.prompt, live]),
    });
    emit({ type: 'shot', prompt: 'old' });
    emit({ type: 'caught_up' });
    emit({ type: 'shot', prompt: 'new' });
    expect(seen).toEqual([['old', false], ['new', true]]);
  });

  test.each(['done', 'error', 'cancelled'])('closes before handling %s, then goes quiet', type => {
    const handler = jest.fn(() => expect(source.close).toHaveBeenCalled());
    const lost = jest.fn();
    streamJob('j1', { [type]: handler, progress: handler, lost });
    emit({ type });
    emit({ type: 'progress' });
    source.onerror();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(lost).not.toHaveBeenCalled();
  });

  test('closes on a terminal event nobody handles', () => {
    streamJob('j1', {});
    emit({ type: 'cancelled' });
    expect(source.close).toHaveBeenCalled();
  });

  test('a dropped connection closes the stream and reports lost once', () => {
    const lost = jest.fn();
    const error = jest.fn();
    streamJob('j1', { lost, error });
    source.onerror();
    source.onerror();
    expect(source.close).toHaveBeenCalledTimes(1);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });

  test('nothing is delivered after close()', () => {
    const handlers = { progress: jest.fn(), done: jest.fn(), lost: jest.fn() };
    const stream = streamJob('j1', handlers);
    stream.close();
    emit({ type: 'progress' });
    emit({ type: 'done' });
    source.onerror();
    for (const h of Object.values(handlers)) expect(h).not.toHaveBeenCalled();
  });
});
