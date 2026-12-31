// The command registry. Pure: no DOM, so the rules can be tested on their own.
//
// An entry is { name, usage, summary, args, help, notes?, llmChat?, run(ctx) }:
//   usage, help, notes  what /help prints (help and notes are HTML)
//   summary, args       what autocomplete shows, and the text it appends
//   llmChat             set if the command also works in an LLM chat: the { help, notes? }
//                       /help prints there
//   run(ctx)            ctx is { raw, parts, cmd, deps, dispatch, commands,
//                       gridRunners, runDefaultMacroOnImage }. Return a promise if a
//                       macro should wait for the command to finish.

export function createRegistry(entries) {
  const byName = new Map();
  for (const entry of entries) {
    const { name, usage, summary, args, help, run } = entry;
    if (!/^\/[a-z0-9-]+$/.test(name)) throw new Error(`bad command name: ${name}`);
    if (byName.has(name)) throw new Error(`duplicate command: ${name}`);
    if (!usage || usage.split(' ')[0] !== name) throw new Error(`${name}: usage must start with the name`);
    if (!summary || !help || typeof args !== 'string') throw new Error(`${name}: missing description`);
    if (entry.llmChat && !entry.llmChat.help) throw new Error(`${name}: llmChat needs help`);
    if (typeof run !== 'function') throw new Error(`${name}: missing run()`);
    byName.set(name, entry);
  }
  const list = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  return { list, get: name => byName.get(name) };
}
