# Look up page addresses through the VPN (LLM chat web search)

## Context

When an LLM chat reads a page, the connection goes through `WEB_PROXY` (gluetun/Surfshark), but
`_public_addresses` (`comfy_chatbot/web_tools.py`) first looks the name up with
`socket.getaddrinfo`. So the home DNS, and any log it keeps, sees every site read. Searches aren't
affected: SearXNG hands names to the proxy.

Outcome: with `WEB_PROXY` set, no site name reaches the local resolver, and the rule that only
checked, public addresses are connected to still holds.

## Approach

With `WEB_PROXY` set, resolve names by DNS over HTTPS (DoH) at `https://1.1.1.1/dns-query`, sent
through the same proxy. Without it, keep `getaddrinfo` as now.

- **Why not let the proxy resolve names?** We could then no longer check that the address is public,
  nor connect to exactly the one checked.
- **Why 1.1.1.1?** As an IP literal it needs no lookup itself, and its certificate is valid for the
  IP (checked). Cloudflare sees the name coming from the VPN's address, not ours. It is a constant,
  not a new setting.
- **No new dependency**: its JSON answers are enough (format checked for A, AAAA, CNAME chains and
  unknown names).

## Changes

### `comfy_chatbot/web_tools.py`

1. `_public_addresses(host, port, deadline, cancel_event)`:
   - an IP literal is used as it is, with no lookup. This also stops the DoH request recursing;
   - with `WEB_PROXY`: `_lookup_by_proxy`; otherwise `getaddrinfo`;
   - the existing "all must be public" check and de-duplication then apply to both.
2. New `_lookup_by_proxy(host, deadline, cancel_event)`:
   - refuse a name without a dot (`localhost`, `router`) without sending it anywhere;
   - ask for A records, and for AAAA only if there are none (VPNs often lack IPv6);
   - keep only answers of the type asked for, so CNAME rows are skipped;
   - `Status` 3 or no addresses: "There is no such site". Any other failure, bad JSON or a
     redirect: "The site's address could not be looked up". **Never fall back to `getaddrinfo`.**
3. New `_ask_dns(host, kind, …)` makes the request with the existing `_get`, which already gives the
   proxy tunnel, TLS checks, deadline, size limit and cancel. `_get` gains an `accept` parameter
   (`application/dns-json` here), and its content-type check allows that type.
4. `_connect` takes and passes on `cancel_event`. Its IPv6-last sort can go if nothing needs it.

Lookups share the page's 15 s limit. There is no cache; each lookup costs one extra TLS connection.

### `tests/test_web_tools.py`

- Update the `_public_addresses` stub in `_Site.local` for the new signature.
- `ProxyTests`: stub `_ask_dns` in place of `getaddrinfo`, and make `getaddrinfo` fail the test if it
  is called with a site's name. Keep the existing cases (checked address used, private refused, no
  way around a failed proxy).
- New cases: CNAME rows skipped; AAAA asked for only without A; unknown name; `Status` 2, bad JSON
  and a failed lookup each give an error and no local lookup; a mixed public and private answer is
  refused; IP literals and dotless names send no query; a redirect to another host is looked up by
  DoH too; `_ask_dns` goes to `1.1.1.1:443` through the proxy.
- Without `WEB_PROXY`, the `AddressTests` stay as they are.

### Docs

- `ADR/llm-web-search.md`: add the decision, and replace the consequence "Names are looked up by the
  appliance either way, so its DNS server sees them". Note that Pi-hole's blocking no longer applies
  to pages the LLM reads.
- `CLAUDE.md`, "Web search in LLM chats": with `WEB_PROXY`, never look a site's name up locally.
- `WEB_PROXY` comments in `config.py` and `docker-compose.yml`: lookups go through it too.
- Repo convention: commit this plan as `plans/llm-web-dns-through-proxy.md` before implementing.

The live compose file needs no change, as `WEB_PROXY` is already set there.

## Verification

1. `.venv/bin/python -m pytest tests/test_web_tools.py tests/test_llm_chats.py
   tests/test_tool_permissions.py -v`, then the full unit tests and `./scripts/lint`.
2. Real lookup: run a small local CONNECT proxy that logs its targets, set `WEB_PROXY` to it, and call
   `read_page("https://example.com/", …)`. Expect `1.1.1.1:443`, then an example.com IP, with
   `getaddrinfo` patched to raise for any site name.
3. Release with `push-to-portainer`, asking before the redeploy as usual.
4. On the live app, have a chat read a site not visited before. It should load, and its name should
   not be in the Pi-hole query log. With gluetun stopped, the read should fail. Both touch the prod
   server, so ask first or hand over the commands.

## Not covered

The identifiable user agent, asking permission for every search, and the destination names Surfshark
can see in TLS handshakes.
