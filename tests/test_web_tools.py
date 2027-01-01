"""Tests for the web tools of LLM chats. See ADR/llm-web-search.md."""

import gzip
import json
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

import requests

from comfy_chatbot import config, web_tools
from comfy_chatbot.ComfyServer import JobCancelled
from comfy_chatbot.web_tools import WebError, WebTools

HTML = {"Content-Type": "text/html; charset=utf-8"}


class _Site(unittest.TestCase):
    """A site on a local port, which ``example.com`` leads to."""

    def setUp(self):
        test = self
        self.pages, self.seen = {}, []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                test.seen.append((self.path, self.headers["Host"]))
                status, headers, body = test.pages[self.path]
                self.send_response(status)
                for item in headers.items():
                    self.send_header(*item)
                self.end_headers()
                for chunk in [body] if isinstance(body, bytes) else body:
                    try:
                        self.wfile.write(chunk)
                    except OSError:
                        return

            def do_POST(self):
                test.seen.append((self.path, self.rfile.read(int(self.headers["Content-Length"])).decode()))
                self.do_GET()

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = server.server_port
        threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.cancel = threading.Event()

    def local(self):
        """Let example.com, and nothing else, lead to the local site."""
        connect = web_tools.socket.create_connection
        real = web_tools._public_addresses

        def addresses(host, *args):
            return ["127.0.0.1"] if host == "example.com" else real(host, *args)
        for p in (patch.object(web_tools, "_public_addresses", addresses),
                  patch.object(web_tools.socket, "create_connection",
                               lambda _address, timeout: connect(("127.0.0.1", self.port), timeout))):
            p.start()
            self.addCleanup(p.stop)

    def read(self, path="/"):
        return web_tools.read_page(f"http://example.com{path}", self.cancel)


class AddressTests(unittest.TestCase):
    def test_only_public_addresses(self):
        for address, public in (
                ("93.184.215.14", True), ("2606:2800:21f::1", True),
                ("127.0.0.1", False), ("10.0.0.1", False), ("192.168.1.135", False),
                ("172.17.0.1", False), ("169.254.169.254", False), ("100.64.0.1", False),
                ("0.0.0.0", False), ("224.0.0.1", False), ("::1", False), ("fe80::1%eth0", False),
                ("fd00::1", False), ("::ffff:192.168.1.1", False), ("::ffff:8.8.8.8", True),
                ("64:ff9b::c0a8:101", False), ("2002:c0a8:101::1", False)):
            self.assertEqual(web_tools._is_public(address), public, address)

    def test_one_private_address_is_enough_to_refuse(self):
        def info(*addresses):
            return [(None, None, None, "", (a, 80)) for a in addresses]
        with patch.object(web_tools.socket, "getaddrinfo", return_value=info("8.8.8.8", "10.0.0.1")), \
                patch.object(web_tools.socket, "create_connection") as connect:
            with self.assertRaisesRegex(WebError, "public internet"):
                web_tools.read_page("http://example.com/", threading.Event())
        connect.assert_not_called()

    def test_the_connection_goes_to_the_address_checked(self):
        with patch.object(web_tools.socket, "getaddrinfo",
                          return_value=[(None, None, None, "", ("8.8.8.8", 443))]) as lookup, \
                patch.object(web_tools.socket, "create_connection", side_effect=OSError) as connect:
            with self.assertRaisesRegex(WebError, "did not answer"):
                web_tools.read_page("https://example.com/", threading.Event())
        self.assertEqual(connect.call_args[0][0], ("8.8.8.8", 443))
        lookup.assert_called_once()

    def test_odd_addresses(self):
        for url in ("ftp://example.com/", "file:///etc/passwd", "http://example.com:8080/",
                    "http://me:pw@example.com/", "http://", "http://example.com:x/", "//example.com"):
            with self.assertRaises(WebError, msg=url):
                web_tools._split(url)
        for host in ("127.0.0.1", "localhost", "[::1]", "2130706433"):
            with self.assertRaisesRegex(WebError, "public internet", msg=host):
                web_tools.read_page(f"http://{host}/", threading.Event())
        self.assertEqual(web_tools._split("https://bücher.example/a b?q=é#x"),
                         ("https", "xn--bcher-kva.example", 443, "/a%20b?q=%C3%A9"))


class PageTests(_Site):
    def setUp(self):
        super().setUp()
        self.local()

    def test_a_page(self):
        self.pages["/a?b=1"] = (200, HTML, "<title>Té</title><p>Hello <b>you</b></p>".encode())
        self.assertEqual(self.read("/a?b=1"), ("Té", "Hello you"))
        self.assertEqual(self.seen, [("/a?b=1", "example.com")])

    def test_redirects_are_followed_but_not_inside(self):
        self.pages["/"] = (302, {"Location": "/next"}, b"")
        self.pages["/next"] = (200, {"Content-Type": "text/plain"}, b"plain")
        self.assertEqual(self.read(), ("", "plain"))
        for inside in ("http://127.0.0.1/", "http://192.168.1.1/admin", "file:///etc/passwd"):
            self.pages["/"] = (302, {"Location": inside}, b"")
            with self.assertRaises(WebError):
                self.read()
        self.pages["/"] = (302, {"Location": "/"}, b"")
        with self.assertRaisesRegex(WebError, "too many times"):
            self.read()

    def test_what_is_refused(self):
        for answer, message in (((404, HTML, b"x"), "HTTP 404"),
                                ((200, {"Content-Type": "application/pdf"}, b"%PDF"), "not a page"),
                                ((200, {**HTML, "Content-Encoding": "br"}, b"x"), "can't be read"),
                                ((200, HTML, b"<script>app()</script>"), "JavaScript")):
            self.pages["/"] = answer
            with self.assertRaisesRegex(WebError, message):
                self.read()

    def test_size_and_compression_are_bounded(self):
        with patch.object(web_tools, "MAX_PAGE_BYTES", 1000):
            for headers, body in (({}, b"a" * 200_000),
                                  ({"Content-Encoding": "gzip"}, gzip.compress(b"a" * 200_000))):
                self.pages["/"] = (200, {"Content-Type": "text/plain", **headers}, body)
                self.assertEqual(len(self.read()[1]), 1000)

    def drip(self):
        for _ in range(200):
            time.sleep(0.02)
            yield b"a"

    def test_a_site_that_drips_is_cut_off(self):
        self.pages["/"] = (200, HTML, self.drip())
        started = time.monotonic()
        with patch.object(web_tools, "PAGE_SECONDS", 0.3), self.assertRaisesRegex(WebError, "too long"):
            self.read()
        self.assertLess(time.monotonic() - started, 2)

    def test_cancel_while_reading(self):
        self.pages["/"] = (200, HTML, self.drip())
        threading.Timer(0.1, self.cancel.set).start()
        with self.assertRaises(JobCancelled):
            self.read()


def answer(*addresses):
    """What the DNS service says of a name with these addresses."""
    return {"Status": 0, "Answer": [{"type": 28 if ":" in a else 1, "data": a} for a in addresses]}


class ProxyTests(unittest.TestCase):
    """Pages read through WEB_PROXY, here a proxy that answers for the site itself."""

    def setUp(self):
        test = self
        self.asked, self.status = [], 200
        self.reply = b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nhello"

        class Proxy(BaseHTTPRequestHandler):
            def do_CONNECT(self):
                test.asked.append(self.path)
                self.send_response(test.status)
                self.end_headers()
                if test.status == 200:
                    while self.rfile.readline().strip():
                        pass
                    self.wfile.write(test.reply)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
        self.port = server.server_port
        threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def read(self, *addresses, proxy=None, url="http://example.com/", dns=None):
        """Read a page whose site has these addresses, or for which ``dns`` answers."""
        real, self.opened, self.looked_up = web_tools.socket.getaddrinfo, [], []
        connect = web_tools.socket.create_connection

        def ask(host, kind, *_args):
            self.looked_up.append((host, kind))
            if dns:
                return dns(host, kind)
            return answer(*(a for a in addresses if (":" in a) == (kind == "AAAA")))

        def lookup(host, *args, **kwargs):
            if host != "127.0.0.1":
                raise AssertionError("looked up locally")
            return real(host, *args, **kwargs)

        def opened(address, *args, **kwargs):
            self.opened.append(address)
            if address[0] != "127.0.0.1":
                raise OSError("not through the proxy")
            return connect(address, *args, **kwargs)
        with patch.object(config, "WEB_PROXY", proxy or f"http://127.0.0.1:{self.port}"), \
                patch.object(web_tools, "_ask_dns", ask), \
                patch.object(web_tools.socket, "getaddrinfo", lookup), \
                patch.object(web_tools.socket, "create_connection", opened):
            return web_tools.read_page(url, threading.Event())

    def test_the_proxy_is_given_the_address_checked(self):
        self.assertEqual(self.read("2606:2800:21f::1", "8.8.8.8"), ("", "hello"))
        self.assertEqual(self.asked, ["8.8.8.8:80"])
        self.assertEqual(self.looked_up, [("example.com", "A")])

    def test_ipv6_is_for_sites_with_nothing_else(self):
        self.assertEqual(self.read("2606:2800:21f::1"), ("", "hello"))
        self.assertEqual(self.looked_up, [("example.com", "A"), ("example.com", "AAAA")])
        self.assertEqual(len(self.asked), 1)
        self.assertIn("2606:2800:21f::1", self.asked[0])

    def test_private_addresses_are_still_refused(self):
        with self.assertRaisesRegex(WebError, "public internet"):
            self.read("8.8.8.8", "192.168.1.1")
        self.assertEqual(self.asked, [])

    def test_aliases_are_skipped(self):
        reply = answer("8.8.8.8")
        reply["Answer"].insert(0, {"type": 5, "data": "other.example."})
        self.assertEqual(self.read(dns=lambda *_: reply), ("", "hello"))
        self.assertEqual(self.asked, ["8.8.8.8:80"])

    def test_names_that_lead_nowhere(self):
        with self.assertRaisesRegex(WebError, "no such site"):
            self.read(dns=lambda *_: {"Status": 3})
        self.assertEqual(len(self.looked_up), 1)
        with self.assertRaisesRegex(WebError, "no such site"):
            self.read()
        self.assertEqual(self.asked, [])

    def test_a_failed_lookup_is_not_tried_locally(self):
        def fail(*_):
            raise WebError("The site did not answer")
        for dns in (fail, lambda *_: {"Status": 2}, lambda *_: {}, lambda *_: [],
                    lambda *_: {"Status": 0, "Answer": [{"type": 1, "data": "nonsense"}]}):
            with self.assertRaisesRegex(WebError, "could not be looked up"):
                self.read(dns=dns)
            self.assertEqual(self.opened, [])

    def test_what_is_never_looked_up(self):
        self.assertEqual(self.read(url="http://8.8.8.8/"), ("", "hello"))
        self.assertEqual(self.looked_up, [])
        for url in ("http://router/", "http://localhost/", "http://192.168.1.1/", "http://[::1]/"):
            with self.assertRaises(WebError, msg=url):
                self.read(url=url)
            self.assertEqual((self.looked_up, self.opened), ([], []))

    def test_a_redirect_is_looked_up_the_same_way(self):
        self.reply = b"HTTP/1.1 302 Found\r\nLocation: http://other.example/\r\n\r\n"
        with self.assertRaisesRegex(WebError, "public internet"):
            self.read(dns=lambda host, _kind: answer(
                "8.8.8.8" if host == "example.com" else "10.0.0.1"))
        self.assertEqual(self.looked_up, [("example.com", "A"), ("other.example", "A")])
        self.assertEqual(self.asked, ["8.8.8.8:80"])

    def test_the_question_goes_through_the_proxy(self):
        self.status = 502
        with patch.object(config, "WEB_PROXY", f"http://127.0.0.1:{self.port}"), \
                self.assertRaisesRegex(WebError, "could not be looked up"):
            web_tools.read_page("http://example.com/", threading.Event())
        self.assertEqual(self.asked, ["1.1.1.1:443"])

    def test_the_question(self):
        for body, error in ((b'{"Status": 0}', None), (b"", ValueError), (b"<html>", ValueError)):
            with patch.object(web_tools, "_get", return_value=(None, "", body)) as get:
                if error:
                    with self.assertRaises(error):
                        web_tools._ask_dns("a&b.example", "A", 1, None)
                else:
                    self.assertEqual(web_tools._ask_dns("a&b.example", "A", 1, None), {"Status": 0})
            self.assertEqual(get.call_args[0][0],
                             "https://1.1.1.1/dns-query?name=a%26b.example&type=A")

    def test_nothing_goes_around_a_proxy_that_fails(self):
        self.status = 502
        with self.assertRaisesRegex(WebError, "did not answer"):
            self.read("8.8.8.8")
        self.assertEqual(self.opened, [("127.0.0.1", self.port)])
        with self.assertRaisesRegex(WebError, "did not answer"):
            self.read("8.8.8.8", proxy="http://127.0.0.1:1")
        self.assertEqual(self.opened, [("127.0.0.1", 1)])
        for wrong in ("127.0.0.1:8888", "proxy", "http://proxy", "http://proxy:x", "socks5://proxy:1"):
            with self.assertRaisesRegex(WebError, "not set up", msg=wrong):
                self.read("8.8.8.8", proxy=wrong)
            self.assertEqual((self.opened, self.looked_up), ([], []))


class TextTests(unittest.TestCase):
    def test_menus_and_scripts_are_left_out(self):
        self.assertEqual(web_tools.page_text(
            "<head><title> A\n page </title><style>p{}</style></head><nav><ul><li>Home</ul></nav>"
            "<h1>News</h1><p>One&amp;two\n<a href=x>three</a>.<ul><li>x<li>y</ul><svg/>"
            "<table><tr><th>a<th>b<tr><td>1<td>2</table><script>if (a<b) {}</script><footer>f</footer>"),
            ("A page", "News\nOne&two three.\n- x\n- y\na | b\n1 | 2"))

    def test_the_main_part_is_preferred_if_there_is_enough_of_it(self):
        long = "word " * 200
        self.assertEqual(web_tools.page_text(f"<p>Cookies!</p><main>{long}</main>")[1], long.strip())
        self.assertEqual(web_tools.page_text("<p>Intro</p><main>short</main>")[1], "Intro\nshort")

    def test_character_sets(self):
        self.assertEqual(web_tools._decode("é".encode("latin-1"), "text/html; charset=ISO-8859-1"), "é")
        self.assertEqual(web_tools._decode(b'<meta charset="cp1252">\x80', "text/html")[-1], "€")
        self.assertEqual(web_tools._decode("é".encode(), "text/html; charset=nonsense"), "é")


class SearchTests(_Site):
    def answer(self, body, status=200):
        self.pages["/search"] = (status, {"Content-Type": "application/json"}, json.dumps(body).encode())

    def search(self):
        with patch.object(config, "SEARXNG_URL", f"http://127.0.0.1:{self.port}"):
            return web_tools.search("two words")

    def test_results(self):
        rows = [{"title": "A\nb", "url": f"https://a.com/{n}", "content": "x" * 999} for n in range(20)]
        self.answer({"results": [{"title": "odd", "url": "javascript:x"}, {"title": "none"}, *rows]})
        results = self.search()
        self.assertEqual(len(results), web_tools.MAX_RESULTS)
        self.assertEqual(results[0], {"title": "A b", "url": "https://a.com/0", "snippet": "x" * 400})
        self.assertEqual(self.seen[0], ("/search", "q=two+words&format=json"))

    def test_failures(self):
        self.answer({"results": [], "unresponsive_engines": [["google", "CAPTCHA"]]})
        with self.assertRaisesRegex(WebError, "engines did not answer"):
            self.search()
        self.answer({"results": []})
        self.assertEqual(self.search(), [])
        self.answer({}, 403)
        with self.assertRaisesRegex(WebError, "could not be reached"):
            self.search()
        with patch.object(web_tools.requests, "post", side_effect=requests.exceptions.ConnectTimeout("two words")), \
                self.assertRaises(WebError) as caught:
            self.search()
        self.assertNotIn("two words", str(caught.exception))


class ToolTests(unittest.TestCase):
    def setUp(self):
        self.said, self.cancel = [], threading.Event()
        rows = [{"title": "A", "url": "https://a.com/x/", "snippet": "s"}]
        for p in (patch.object(web_tools, "search", side_effect=lambda q: rows),
                  patch.object(web_tools, "read_page", side_effect=lambda url, _c: ("T", "text of " + url))):
            p.start()
            self.addCleanup(p.stop)

    def tools(self, *messages):
        return WebTools(list(messages), self.cancel, self.said.append)

    def read(self, tools, url):
        return tools.run("read_page", json.dumps({"url": url}))

    def test_a_search_then_a_page(self):
        tools = self.tools()
        self.assertIn("only addresses from", self.read(tools, "https://a.com/x"))
        self.assertEqual(tools.run("web_search", '{"query": " cats "}'), "1. A\nhttps://a.com/x/\ns")
        self.assertIn("text of https://a.com/x/", self.read(tools, "http://A.com/x#part"))
        self.assertEqual(tools.steps, [
            {"kind": "search", "query": "cats", "results": ["https://a.com/x/"]},
            {"kind": "page", "url": "https://a.com/x/", "title": "T"}])
        self.assertEqual(self.said, ["Searching for “cats”…", "Reading a.com…"])

    def test_an_address_the_chat_has_not_seen_is_never_fetched(self):
        tools = self.tools({"role": "user", "content": "hi"},
                           {"role": "assistant", "content": "see https://evil.com/"})
        tools.run("web_search", '{"query": "cats"}')
        for url in ("https://evil.com/", "https://a.com/x?secret=1", "https://a.com/y", "https://a.com"):
            self.assertIn("Error", self.read(tools, url))
        web_tools.read_page.assert_not_called()

    def test_addresses_from_the_user_and_from_earlier_answers(self):
        tools = self.tools(
            {"role": "user", "content": "Read (https://b.com/a_(b)), and www.c.org/d."},
            {"role": "assistant", "content": "", "web": [       # as saved before "steps"
                {"kind": "search", "query": "q", "results": ["https://d.com/1"]}]},
            {"role": "assistant", "content": "", "steps": [
                {"kind": "page", "url": "https://e.com/2", "title": ""},
                {"kind": "other", "url": "https://evil.com/", "results": ["https://evil.com/"]}]})
        self.assertIn("only addresses from", self.read(tools, "https://evil.com/"))
        for url in ("https://b.com/a_(b", "https://www.c.org/d", "https://d.com/1", "https://e.com/2"):
            self.assertIn("text of", self.read(tools, url), url)

    def test_failures_and_nonsense_are_told_to_the_model(self):
        tools = self.tools({"role": "user", "content": "https://b.com"})
        for name, arguments in (("rm", "{}"), ("web_search", "{"), ("web_search", "[]"),
                                ("web_search", '{"query": 3}'), ("read_page", "{}")):
            self.assertTrue(tools.run(name, arguments).startswith("Error"))
        self.assertEqual(tools.steps, [])
        web_tools.read_page.side_effect = WebError("HTTP 500")
        self.assertEqual(self.read(tools, "https://b.com"), "Error: HTTP 500")
        self.assertEqual(tools.steps[0]["error"], "HTTP 500")

    def test_limits(self):
        web_tools.read_page.side_effect = lambda *_: ("T", "x" * 50_000)
        tools = self.tools({"role": "user", "content": "https://b.com"})
        self.assertLess(len(self.read(tools, "https://b.com")), web_tools.MAX_PAGE_CHARS + 200)
        for _ in range(web_tools.MAX_CALLS):
            last = tools.run("web_search", '{"query": "x"}')
        self.assertIn("no more searches", last)
        self.assertEqual(len(tools.steps), web_tools.MAX_CALLS)
        self.cancel.set()
        with self.assertRaises(JobCancelled):
            tools.run("web_search", '{"query": "x"}')


if __name__ == "__main__":
    unittest.main()
