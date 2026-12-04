// Saving the default macro, shared by the macro commands and the image button.

// Persist the default macro server-side so it survives a reload. Pass null to
// clear it. Fire-and-forget: the in-memory state.defaultMacro is the source of
// truth for this session; persistence just makes it stick to the next one.
export function persistDefaultMacro(name) {
  fetch('/api/default-macro', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: name || null }),
  }).catch(() => {});
}
