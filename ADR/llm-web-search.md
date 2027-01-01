# ADR: web search in LLM chats

## Context

LLM chats answered only from what the model already knew. Asked for the current Blender, Qwen4
said 4.5; with search it finds 5.3. Basalt takes OpenAI-style `tools` and parses the calls of
Qwen4 and Gemma 4, so the model can decide when to look something up.

## Decision

- **The chat asks before the web is first used**, as searches send words chosen by the model,
  perhaps from a private chat, off the appliance (`ADR/llm-tool-permissions.md`; at first this was a
  🌐 switch per chat). Without `SEARXNG_URL` the web isn't offered.
- **Two tools**, `web_search` and `read_page` (`web_tools.py`), run by the app inside the turn's job.
  `basalt.chat(tools=…)` runs the calls, adds the results and asks again. Text written beside a call
  is dropped.
- **SearXNG, self-hosted**, finds the results: no account, key or cost. Its container publishes no
  port, logs nowhere and caches in memory, and queries are POSTed, so none reaches the plain disk
  (`ADR/private-logs.md`).
- **Only addresses already in the chat can be read**: search results, pages opened before, and what
  the user typed. A hostile page could otherwise have the model put the conversation in an address.
  Links inside pages are therefore not offered.
- **Only the public internet can be reached.** Every address a name resolves to must be public, the
  connection goes to the address that was checked, and each redirect is checked again.
- **Pages can be read through an HTTP proxy**, such as a VPN's (`WEB_PROXY`). The proxy is asked
  to CONNECT to the address that was checked, for http too, so the rule above still holds. If it
  fails, so does the page: nothing goes around it. SearXNG needs its own `outgoing.proxies`.
- **With a proxy, names are looked up through it too**, by DNS over HTTPS at 1.1.1.1. Looking them
  up locally told the home DNS server, and its log, every site that was read. Letting the proxy do
  it would have lost the check that the address is public. The service is given by address, so it
  needs no lookup itself, and it sees the proxy's address, not ours. A failed lookup fails the page;
  names without a dot aren't sent.
- **Limits**: 6 rounds and 12 calls a turn; 8 results; 12,000 characters, 2 MB and 15 s a page.
- **The last round is announced in its result** (`LAST_ROUND_NOTE`) as well as by
  `tool_choice: "none"`. With that alone, qwen4-unbound wrote its next call out as the answer every
  time it was tried; with the note it answered every time.
- **What was looked up is saved with the answer** (`web`) and shown folded under it. Results aren't
  sent again on later turns, but their pages can be reopened.
- **A full context** loses old turns first, then old results of the current question.

## Consequences

- Sites that are read see the appliance's address, or the proxy's. Without a proxy the home DNS
  server sees their names. With one it doesn't, so its blocking (Pi-hole) doesn't apply to them, and
  each site costs one more connection. Some refuse automated readers (blender.org
  answers 403); the model is told and tries another.
- Searched answers took 7 to 16 seconds with Qwen4.
- SearXNG leaves out Wikipedia, Wikidata and OpenStreetMap as engines unless
  `SEARXNG_CONTACT_URL` is set, which would be sent to them. Wikipedia pages still turn up through
  the others.
- Search engines may block SearXNG for a while; the model is told the search failed.

## Not covered

PDFs, pages that need JavaScript, following links, and `/llm`, sequences and stories. Pictures are in
`ADR/llm-web-pictures.md`.
