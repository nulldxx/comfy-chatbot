// What both pages (chat.js and chat_app.js) do as they open.

import { api } from './api.js';

const STORAGE_POLL_MS  = 1000;
const STORAGE_MAX_POLLS = 600; // ~10 min: a big volume's e2fsck is not quick

// Resolves true once the encrypted output volume is mounted, or false if it never is.
// `notify` is called once if there is a wait.
export function pollStorageReady(notify, attempt = 0) {
  return api('/api/storage-status')
    .then(s => (s && s.ready) ? true : retryStorage(notify, attempt))
    // An expired session (idle lockdown, or a restart) is already on its way to the
    // login form; polling on would be pointless.
    .catch(err => err.status === 401 ? false : retryStorage(notify, attempt));
}

function retryStorage(notify, attempt) {
  if (attempt === 0) notify();
  if (attempt >= STORAGE_MAX_POLLS) return false;
  return new Promise(res => setTimeout(res, STORAGE_POLL_MS))
    .then(() => pollStorageReady(notify, attempt + 1));
}

// A chat records under this until it is named.
export function newTempSessionName() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `temp-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
       + `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
