// Changing the chat's default macro, shared by the macro commands and the image button.

import { state } from '../state.js';

// Pass null to clear it. chat.js saves the chat on the event.
export function setDefaultMacro(name) {
  state.defaultMacro = name;
  document.dispatchEvent(new CustomEvent('default-macro-changed'));
}
