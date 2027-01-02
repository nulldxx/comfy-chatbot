"""Tests for basalt.py against a stand-in Basalt on a local port."""

import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from comfy_chatbot import basalt, config
from comfy_chatbot.ComfyServer import JobCancelled

HOST = "127.0.0.1"


def delta(finish=None, usage=None, **fields):
    event = {"choices": [{"index": 0, "delta": fields, "finish_reason": finish}]}
    return {**event, **({"usage": {"completion_tokens": usage}} if usage is not None else {})}


def stream(*events):
    return 200, [b": keep-alive\n\n", *(b"data: " + json.dumps(e).encode() + b"\n\n" for e in events),
                 b"data: [DONE]\n\n"]


def reply(text):
    return stream(delta(role="assistant", content=""), delta(content=text), delta("stop", 5))


def error(status, message):
    return status, [json.dumps({"error": {"message": message}}).encode()]


class _Fixture(unittest.TestCase):
    def setUp(self):
        test = self
        self.answers, self.asked = [], []

        class Handler(BaseHTTPRequestHandler):
            def _send(self, status, chunks):
                self.send_response(status)
                self.end_headers()
                for chunk in chunks:
                    self.wfile.write(chunk)
                    self.wfile.flush()

            def do_GET(self):
                status, body = test.answers.pop(0)
                self._send(status, [json.dumps(body).encode()])

            def do_POST(self):
                test.asked.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self._send(*test.answers.pop(0))

            def log_message(self, *_args):
                pass

        self.server = ThreadingHTTPServer((HOST, 0), Handler)
        thread = threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        for p in (patch.object(config, "BASALT_PORT", self.server.server_port),
                  patch.object(config, "COMFY_WORKFLOW_DIR", self.dir)):
            p.start()
            self.addCleanup(p.stop)


class HealthAndModelTests(_Fixture):
    def test_up_means_past_reading_its_configuration(self):
        self.answers = [(200, {"service": "basalt", "loaded": False}),
                        (503, {"service": "basalt", "status": "starting"}),
                        (200, {"service": "something else"}), (200, ["x"])]
        self.assertEqual([basalt.is_up(HOST) for _ in range(4)], [True, False, False, False])

    def test_state_says_whether_a_model_holds_the_gpu(self):
        cases = [({"loaded": True}, "loaded"), ({"loading": True}, "loading"), ({}, "idle"),
                 ({"loaded": True, "swap": {"to": "gemma4"}}, "loading"),
                 ({"loaded": False, "loaded_models": ["qwen4"]}, "loaded")]
        self.answers = [(200, {"service": "basalt", **body}) for body, _ in cases]
        self.assertEqual([basalt.state(HOST) for _ in cases], [want for _, want in cases])

    def test_unload_names_every_model_on_the_gpu(self):
        rows = {"data": [{"id": name, "status": {"value": status}} for name, status in (
            ("a", "loaded"), ("b", "unloaded"), ("c", "loading"))]}
        ok = (200, [b"{}"])
        self.answers = [(200, rows), ok, ok]
        self.assertTrue(basalt.unload(HOST))
        self.assertEqual(self.asked, [{"model": "a"}, {"model": "c"}])
        self.answers = [(200, rows), error(409, "busy"), ok]
        self.assertFalse(basalt.unload(HOST))
        self.answers = [(200, {"data": []})]
        self.assertTrue(basalt.unload(HOST))
        self.answers = [(503, {})]
        self.assertFalse(basalt.unload(HOST))

    def test_models_are_listed_then_remembered(self):
        def row(name, status):
            return {"id": name, "status": {"value": status}}
        self.answers = [(200, {"data": [row("a", "unloaded"), row("b", "loaded"), row("c", "failed")]}),
                        (500, {})]
        self.assertEqual(basalt.list_models(HOST),
                         {"models": ["a", "b"], "default": "b", "chat_default": "b",
                          "running": True})
        self.assertEqual(basalt.list_models(HOST),
                         {"models": ["a", "b"], "default": "a", "chat_default": "a",
                          "running": False})

    def test_the_default_is_gemma_even_when_another_is_loaded(self):
        def default(*names, wanted="gemma4", loaded=()):
            with patch.object(config, "BASALT_DEFAULT_MODEL", wanted):
                return basalt._default_model(list(names), loaded)
        self.assertEqual(default("qwen4", "gemma4-heretic", loaded=["qwen4"]), "gemma4-heretic")
        self.assertEqual(default("gemma4-heretic", "gemma4"), "gemma4")
        self.assertEqual(default("a", "b", loaded=["b"]), "b")
        self.assertEqual(default("a", "b", wanted="", loaded=["b"]), "b")
        self.assertIsNone(default())

    def test_llm_chats_have_their_own_default(self):
        self.assertEqual(basalt._defaults(["gemma4", "qwen4", "qwen4-unbound"]),
                         {"default": "gemma4", "chat_default": "qwen4-unbound"})
        self.assertEqual(basalt._defaults(["a", "gemma4"])["chat_default"], "gemma4")

    def test_the_expected_default_needs_no_connection(self):
        self.assertEqual(basalt.expected_default(HOST), config.BASALT_DEFAULT_MODEL)
        basalt._remember(HOST, ["qwen4", "gemma4-heretic"])
        self.assertEqual(basalt.expected_default(HOST), "gemma4-heretic")

    def test_down_and_never_seen(self):
        (self.dir / ".basalt-models.json").write_text("{")
        with patch.object(config, "BASALT_PORT", 1):
            self.assertEqual(basalt.list_models(HOST),
                             {"models": [], "default": None, "chat_default": None,
                              "running": False})


class ChatTests(_Fixture):
    TURNS = [{"role": "system", "content": "s"},
             {"role": "user", "content": "1"}, {"role": "assistant", "content": "a1"},
             {"role": "user", "content": "2"}, {"role": "assistant", "content": "a2"},
             {"role": "user", "content": "3"}]

    def _chat(self, *answers, messages=None, cancel=None, progress=None):
        self.answers = list(answers)
        return basalt.chat(HOST, "m", messages or self.TURNS, cancel or threading.Event(),
                           (progress if progress is not None else []).append)

    def test_collects_the_answer_without_the_thinking(self):
        progress = []
        text = self._chat(stream(delta(role="assistant", content=""), delta(reasoning_content="hm"),
                                 delta(reasoning_content="m"), delta(content=" Hé"),
                                 delta(content="llo\n"), delta("stop", 9)), progress=progress)
        self.assertEqual(text, "Héllo")
        self.assertEqual(progress, ["Thinking…", "Writing the answer…"])
        self.assertEqual(self.asked, [{"model": "m", "messages": self.TURNS, "stream": True,
                                       "max_tokens": 0}])

    def test_errors(self):
        for answer, message in (
                (error(404, "x"), "no model called m. Pick one with /llm"),
                (error(400, "started without image input"), "without image input"),
                (stream({"error": {"message": "load failed"}}), "load failed"),
                (stream(delta("stop", 0)), "m returned no text"),
                ((502, [b"<html>"]), "HTTP 502"),
                ((200, [b"data: {}\n\n"]), "closed the connection")):
            with self.assertRaisesRegex(basalt.BasaltError, message):
                self._chat(answer)
            self.assertEqual(len(self.asked), 1)
            self.asked.clear()
        with patch.object(config, "BASALT_PORT", 1), \
                self.assertRaisesRegex(basalt.BasaltError, "Lost contact"):
            self._chat()

    def test_cancel_is_noticed_on_a_keep_alive(self):
        cancel = threading.Event()
        cancel.set()
        with self.assertRaises(JobCancelled):
            self._chat(reply("never"), cancel=cancel)

    def test_an_overlong_conversation_forgets_its_oldest_turns(self):
        full = error(400, "the prompt is longer than the context")
        self.assertEqual(self._chat(full, full, reply("ok")), "ok")
        sent = [[m["content"] for m in body["messages"]] for body in self.asked]
        self.assertEqual(sent, [["s", "1", "a1", "2", "a2", "3"], ["s", "2", "a2", "3"], ["s", "3"]])

    def test_a_reply_squeezed_by_the_context_is_asked_again(self):
        self.assertEqual(self._chat(stream(delta(content="Hel"), delta("length", 3)), reply("Hello")),
                         "Hello")
        # A long reply that hit the end is kept: dropping turns wouldn't help it.
        self.assertEqual(self._chat(stream(delta(content="long"), delta("length", 9000))), "long")

    def test_streams_pieces_and_says_when_it_starts_again(self):
        seen = []
        self.answers = [stream(delta(content="Hel"), delta("length", 3)),
                        stream(delta(content="Hel"), delta(content="lo"), delta("stop", 2))]
        text = basalt.chat(HOST, "m", self.TURNS, threading.Event(), on_delta=seen.append,
                           on_reset=lambda: seen.append(None), reasoning_effort="none")
        self.assertEqual((text, seen), ("Hello", ["Hel", None, "Hel", "lo"]))
        self.assertEqual(self.asked[0]["reasoning_effort"], "none")

    def test_a_refusal_is_told_from_a_failure(self):
        with self.assertRaises(basalt.RefusedError):
            self._chat(error(400, "this model does not read video"))

    def test_a_question_too_long_by_itself_fails(self):
        with self.assertRaisesRegex(basalt.BasaltError, "context"):
            self._chat(error(400, "over the context"), messages=self.TURNS[-1:])

    def test_an_image_travels_inline(self):
        image = self.dir / "a.webp"
        image.write_bytes(b"abc")
        content = basalt.user_message("what?", image)["content"]
        self.assertEqual(content[0]["image_url"]["url"], "data:image/webp;base64,YWJj")
        self.assertEqual(content[1]["text"], "what?")


def call(index, name, *arguments):
    """The stream of a tool call: its id and name, then its arguments in pieces."""
    return [delta(tool_calls=[{"index": index, "id": f"c{index}", "type": "function",
                               "function": {"name": name, "arguments": ""}}]),
            *(delta(tool_calls=[{"index": index, "function": {"arguments": a}}]) for a in arguments)]


class _Tools:
    definitions = [{"type": "function", "function": {"name": "look"}}]

    def __init__(self, run=None):
        self.ran, self.lost = [], []
        self._run = run or (lambda: f"result {len(self.ran)}")
        self.checked = []

    def run(self, name, arguments):
        self.ran.append((name, arguments))
        return self._run()

    def failed(self, *call):
        self.lost.append(call)

    def missed(self, text, thoughts=""):
        self.checked.append((text, thoughts))
        return "[call it]" if "button" in text else None


class ToolTests(_Fixture):
    ASK = [{"role": "user", "content": "q"}]
    CALL = stream(delta(reasoning_content="hm"), *call(0, "look", '{"a"', ":1}"), delta("tool_calls", 9))

    def _chat(self, *answers, tools=None, messages=None, cancel=None, seen=None):
        self.answers = list(answers)
        seen = [] if seen is None else seen
        return basalt.chat(HOST, "m", messages or self.ASK, cancel or threading.Event(),
                           on_delta=seen.append, on_reset=lambda: seen.append(None),
                           tools=tools or _Tools())

    def test_calls_are_run_and_their_results_sent_back(self):
        tools, seen = _Tools(), []
        text = self._chat(stream(delta(reasoning_content="h"), delta(reasoning_content="m"),
                                 delta(content="Let me look."), *call(0, "look", '{"a"', ":1}"),
                                 *call(1, "look", "{}"), delta("tool_calls", 9)),
                          reply("Done"), tools=tools, seen=seen)
        self.assertEqual((text, seen), ("Done", ["Let me look.", None, "Done"]))
        self.assertEqual(tools.ran, [("look", '{"a":1}'), ("look", "{}")])
        self.assertEqual(self.asked[0]["tools"], _Tools.definitions)
        self.assertNotIn("tool_choice", self.asked[0])
        self.assertEqual(self.asked[1]["messages"], [*self.ASK, {
            "role": "assistant", "content": "Let me look.", "reasoning_content": "hm", "tool_calls": [
                {"id": "c0", "type": "function", "function": {"name": "look", "arguments": '{"a":1}'}},
                {"id": "c1", "type": "function", "function": {"name": "look", "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": "c0", "content": "result 1"},
            {"role": "tool", "tool_call_id": "c1", "content": "result 2"}])

    def test_the_last_round_says_to_answer(self):
        tools, rounds = _Tools(), basalt.MAX_TOOL_ROUNDS
        self.assertEqual(self._chat(*[self.CALL] * rounds, reply("ok"), tools=tools), "ok")
        self.assertEqual(len(tools.ran), rounds)
        self.assertEqual([body.get("tool_choice") for body in self.asked], [None] * rounds + ["none"])
        notes = [basalt.LAST_ROUND_NOTE in m["content"] for m in self.asked[-1]["messages"] if m["role"] == "tool"]
        self.assertEqual(notes, [False] * (rounds - 1) + [True])

    def test_a_call_cut_off_is_not_run(self):
        tools = _Tools()
        with self.assertRaisesRegex(basalt.BasaltError, "no text"):
            self._chat(stream(*call(0, "look", "{}"), delta("length", 9000)), tools=tools)
        self.assertEqual(tools.ran, [])

    def test_calls_that_are_never_run_are_reported(self):
        tools, cut = _Tools(), call(0, "look", '{"a"')
        self.assertEqual(self._chat(stream(delta(content="Hm"), *cut, delta("length", 9000)), tools=tools), "Hm")
        (name, error, sent), = tools.lost
        self.assertEqual((name, sent), ("look", '{"a"'))
        self.assertIn("ran out of room", error)
        with self.assertRaisesRegex(basalt.BasaltError, "no text, only a call to look .*ran out of room"):
            self._chat(stream(*cut, delta("length", 9000)))

        tools = _Tools()
        late = stream(delta(content="Hm"), *call(0, "look", "{}"), delta("tool_calls", 9))
        self.assertEqual(self._chat(*[self.CALL] * basalt.MAX_TOOL_ROUNDS, late, tools=tools), "Hm")
        self.assertIn("limit", tools.lost[0][1])

        tools = _Tools()            # one that was asked for again isn't lost
        turns = [{"role": "user", "content": "1"}, {"role": "assistant", "content": "a"}, *self.ASK]
        self._chat(stream(*cut, delta("length", 3)), reply("ok"), tools=tools, messages=turns)
        self.assertEqual(tools.lost, [])

    def test_an_answer_that_lacks_its_call_is_asked_for_once_more(self):
        claim, tools, seen = reply("Press the button"), _Tools(), []
        self.assertEqual(self._chat(claim, self.CALL, reply("Press the button"), tools=tools, seen=seen),
                         "Press the button")
        self.assertEqual(len(tools.ran), 1)
        self.assertEqual(self.asked[1]["messages"], [{"role": "user", "content": "q\n\n[call it]"}])
        self.assertEqual(seen[:2], ["Press the button", None])

        self.asked.clear()                          # only once
        self.assertEqual(self._chat(claim, claim), "Press the button")
        self.assertEqual(len(self.asked), 2)

        picture = [{"role": "user", "content": [basalt.text_part("q")]}]
        self.assertEqual(self._chat(claim, reply(""), messages=picture), "Press the button")
        self.assertEqual(self.asked[-1]["messages"][0]["content"],
                         [basalt.text_part("q"), basalt.text_part("[call it]")])

        tools = _Tools()
        self._chat(stream(delta(reasoning_content="hm"), delta(content="Fine"), delta("stop", 9)), tools=tools)
        self.assertEqual(tools.checked, [("Fine", "hm")])

    def test_a_full_context_loses_old_turns_then_old_results(self):
        full = error(400, "over the context")
        turns = [{"role": "user", "content": "1"}, {"role": "assistant", "content": "a"}, *self.ASK]
        self.assertEqual(self._chat(self.CALL, self.CALL, full, full, reply("ok"), messages=turns), "ok")
        sent = [[m["content"] for m in body["messages"]] for body in self.asked[2:]]
        self.assertEqual(sent, [["1", "a", "q", "", "result 1", "", "result 2"],
                                ["q", "", "result 1", "", "result 2"],
                                ["q", "", basalt.DROPPED_RESULT, "", "result 2"]])
        with self.assertRaisesRegex(basalt.BasaltError, "context"):
            self._chat(self.CALL, full)

    LOOKED = [basalt.text_part("p1"), basalt.media_part("image", "image/jpeg", b"x")]

    def test_pictures_in_a_result(self):
        rounds = basalt.MAX_TOOL_ROUNDS
        self._chat(*[self.CALL] * rounds, reply("ok"), tools=_Tools(lambda: list(self.LOOKED)))
        results = [m["content"] for m in self.asked[-1]["messages"] if m["role"] == "tool"]
        self.assertEqual(results, [self.LOOKED] * (rounds - 1) + [
            [*self.LOOKED, basalt.text_part(basalt.LAST_ROUND_NOTE)]])

    def results(self, n=-1):
        return [(m["role"], m["content"]) for m in self.asked[n]["messages"] if m["role"] in ("tool", "user")][1:]

    def test_a_model_that_takes_no_pictures_in_a_result_gets_them_after_it(self):
        tools = _Tools(lambda: list(self.LOOKED))
        two = stream(*call(0, "look", "{}"), *call(1, "look", "{}"), delta("tool_calls", 9))
        self.assertEqual(self._chat(two, error(400, "no match"), self.CALL, reply("ok"), tools=tools), "ok")
        follow = basalt.text_part(basalt.PICTURES_FOLLOW)
        self.assertEqual(self.results(), [
            ("tool", "p1"), ("tool", "p1"), ("user", [follow, *self.LOOKED * 2]),
            ("tool", "p1"), ("user", [follow, *self.LOOKED])])

    def test_a_full_context_still_keeps_the_question(self):
        full = error(400, "over the context")
        self._chat(self.CALL, error(400, "no match"), self.CALL, full, reply("ok"),
                   tools=_Tools(lambda: list(self.LOOKED)))
        self.assertEqual(self.asked[-1]["messages"][0], self.ASK[0])
        self.assertEqual([content for role, content in self.results() if role == "tool"],
                         [basalt.DROPPED_RESULT, "p1"])

    def test_a_model_that_cannot_see_gets_the_text(self):
        tools, no = _Tools(lambda: list(self.LOOKED)), error(400, "no vision")
        self.assertEqual(self._chat(self.CALL, no, no, self.CALL, reply("ok"), tools=tools), "ok")
        self.assertEqual(self.results(), [("tool", basalt.NO_PICTURES_NOTE + "\np1")] * 2)
        with self.assertRaises(basalt.RefusedError):
            self._chat(self.CALL, no, no, no, tools=tools)

    def test_cancel_while_a_tool_runs(self):
        def run():
            raise JobCancelled()
        with self.assertRaises(JobCancelled):
            self._chat(self.CALL, tools=_Tools(run))


if __name__ == "__main__":
    unittest.main()
