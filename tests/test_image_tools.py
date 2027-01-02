"""Tests for pictures in LLM chats: proposing, making and keeping them. See ADR/llm-images.md."""

import json
import threading
import time
import unittest
from unittest.mock import patch

from PIL import Image

from comfy_chatbot import basalt, catalogue, config, gpu_engine, image_store, image_tools, llm_chats, server_status
from comfy_chatbot import generation_service as gs
from tests.test_llm_chats import CLIP, PIC, _Fixture
from tests.workflow_kinds import patch_workflow_dir

CHAT = "greeting-ann"
LLM_SESSION = gpu_engine.llm_session          # which _Fixture replaces
STEP = {"kind": "image", "id": "p1", "prompt": "a cat", "shape": "wide", "files": []}


class _Images(_Fixture):
    """A chat with both workflows. ``core`` stands in for the ComfyUI run."""

    def setUp(self):
        super().setUp()
        self.runs, self.made = [], 0
        for kind, name in (("generation", "krea/t2i"), ("image2image", "qwen")):
            folder = self.dir / "workflows" / kind
            path = folder / f"{name}.json"
            path.parent.mkdir(parents=True)
            path.write_text("{}")
            p = patch_workflow_dir(kind, folder)
            p.start()
            self.addCleanup(p.stop)
        for p in (patch.object(image_store, "IMAGES_DIR", self.dir),
                  patch.object(gs, "IMAGES_DIR", self.dir),
                  patch.object(config, "INPAINT_INPUTS_DIR", self.dir / ".inpaint-inputs"),
                  patch.object(config, "LLM_IMAGE_WORKFLOW", "krea/t2i.json@int8"),
                  patch.object(config, "LLM_IMAGE_LORAS", "<lora:krea2/style:1>"),
                  patch.object(config, "LLM_EDIT_WORKFLOW", "qwen"),
                  patch.object(gs, "_run_generation_core", side_effect=self._core)):
            p.start()
            self.addCleanup(p.stop)
        Image.new("RGB", (8, 8)).save(self.refs / "a.png")
        self.core = lambda _cancel: None

    def _core(self, _job_id, _channel, cancel, request):
        self.runs.append(request)
        self.core(cancel)
        self.made += 1
        (self.dir / f"out{self.made}.png").write_bytes(b"made")
        return [f"/images/out{self.made}.png"]

    def hold_core(self):
        started, release = threading.Event(), threading.Event()

        def core(cancel):
            started.set()
            while not release.is_set():
                if cancel.wait(0.005):
                    raise gs.JobCancelled()
        self.core = core
        return started, release

    def proposes(self, *calls):
        """Have the model make tool calls, then answer."""
        def answer(_messages, _cancel, on_delta):
            self.results = [self.tools.run(name, json.dumps(args)) for name, args in calls]
            on_delta("Here")
            return "Here"
        self.answer = answer

    def chat(self, *steps, name=CHAT, attachments=(), settings=None):
        folder = self.dir / "sessions"
        folder.mkdir(exist_ok=True)
        question = {"role": "user", "content": "draw", "attachments": list(attachments)}
        (folder / f"{name}.json").write_text(json.dumps({
            "kind": "llm", "recordingName": name, "system": "", "settings": settings or {},
            "messages": [question, {"role": "assistant", "content": "Here", "steps": [dict(s) for s in steps]}]}))

    def make(self, proposal="p1", prompt="a cat", name=CHAT, wait=True, status=200):
        resp = self.client.post(f"/api/llm-chats/{name}/images", json={"id": proposal, "prompt": prompt})
        self.assertEqual(resp.status_code, status, resp.get_json())
        if status != 200:
            return resp.get_json()["error"]
        job = gs.jobs[resp.get_json()["job_id"]]
        return self.finish(job) if wait else job

    def steps(self, name=CHAT):
        return self.doc(name)["messages"][1]["steps"]


SLOTS = json.dumps([f"<REFERENCE_IMAGE_{n}>" for n in (2, 3, 4)])
DOG, HAT = ({**PIC, "url": f"/references-file/{n}.png", "name": f"{n}.png"} for n in ("dog", "hat"))
PAIR = {"source": {"url": PIC["url"], "name": "cat.png"}, "others": [{"url": DOG["url"], "name": "dog.png"}]}


class _Several(_Images):
    """The edit template takes 4 pictures."""

    def setUp(self):
        super().setUp()
        self.template = self.dir / "workflows" / "image2image" / "qwen.json"
        self.template.write_text(SLOTS)
        for name in ("dog", "hat"):
            Image.new("RGB", (8, 8)).save(self.refs / f"{name}.png")


class ProposalTests(_Images):
    def tools_for(self, *attachments):
        return image_tools.ImageTools([{"role": "user", "content": "", "attachments": list(attachments)}],
                                      threading.Event(), print)

    def test_a_proposal_is_saved_and_nothing_runs_without_a_click(self):
        self.proposes(("generate_image", {"prompt": "a cat <lora:evil:2> asleep", "shape": "tall"}))
        done = self.finish(self.ask(text="draw a cat"))
        step, = done["steps"]
        self.assertEqual(step, {"kind": "image", "id": step["id"], "prompt": "a cat asleep",
                                "shape": "tall", "files": []})
        self.assertEqual(self.steps(), [step])
        self.assertIn("not made yet", self.results[0])
        self.assertNotIn("allowed", self.doc(CHAT))
        self.assertEqual((self.runs, gs.active_llm_images(CHAT)), ([], []))

    def test_editing_is_offered_only_with_a_picture(self):
        for attachments, names in (((), ["generate_image"]), ((CLIP,), ["generate_image"]),
                                   ((PIC,), ["generate_image", "edit_image"])):
            tools = self.tools_for(*attachments)
            self.assertEqual(tools.names(), names)
            self.assertEqual("edit_image" in tools.instructions, len(names) == 2)
        self.assertIn("oldest first: cat.png.", tools.instructions)
        tools.run("edit_image", '{"image": " CAT.png ", "prompt": "Make the cat blue"}')
        self.assertEqual(tools.steps[0]["source"], {"url": PIC["url"], "name": "cat.png"})
        self.assertIn("These can be edited: cat.png",
                      tools.run("edit_image", '{"image": "dog.png", "prompt": "x"}'))

    def test_nonsense_from_the_model(self):
        tools = self.tools_for(PIC)
        for arguments in ({}, {"prompt": 3}, {"prompt": " <lora:x:1> "}, {"prompt": "x" * 7000},
                          {"prompt": "x", "image": ["cat.png"]}):
            self.assertTrue(tools.run("edit_image", json.dumps(arguments)).startswith("Error"))
        for shape in ("round", ["wide"], None, {}):
            self.assertNotIn("Error", tools.run("generate_image", json.dumps({"prompt": "x", "shape": shape})))
        self.assertEqual({s["shape"] for s in tools.steps}, {"square"})
        self.assertIn("no more", tools.run("generate_image", '{"prompt": "x"}'))
        self.assertEqual(len(tools.steps), image_tools.MAX_PROPOSALS)

    def test_a_failed_edit_is_saved_with_the_answer(self):
        self.proposes(("edit_image", {"image": "dog.png", "prompt": "Make it blue"}),
                      ("edit_image", {"prompt": "Make it blue"}))
        steps = self.finish(self.ask(text="make it blue", attachments=[PIC]))["steps"]
        self.assertEqual([(s["kind"], s["tool"]) for s in steps], [("failed", "edit_image")] * 2)
        self.assertIn("no such picture", steps[0]["error"])
        self.assertIn("dog.png", steps[0]["sent"])
        self.assertEqual(self.steps(), steps)
        bad = self.tools_for(PIC)
        self.assertIn("not a valid JSON", bad.run("edit_image", '{"prompt": "x'))

    def test_why_editing_is_not_offered(self):
        gone = {**PIC, "url": "/references-file/gone.png", "name": "old.png"}
        self.assertIn("no longer there", self.tools_for(gone).instructions)
        self.assertIn("old.png is no longer there",
                      self.tools_for(PIC, gone).run("edit_image", '{"image": "old.png", "prompt": "x"}'))
        with patch.object(config, "LLM_EDIT_WORKFLOW", "gone"), self.assertLogs("comfy_chatbot.app", "WARNING"):
            self.assertIn("no workflow", self.tools_for(PIC).instructions)
        self.assertNotIn("can't edit", self.tools_for().instructions)

    def test_not_offered_without_its_workflow(self):
        with patch.object(config, "LLM_IMAGE_WORKFLOW", "gone"), \
             self.assertLogs("comfy_chatbot.app", "WARNING"):
            self.assertEqual(self.tools_for(PIC).names(), ["edit_image"])
            self.assertFalse(self.tools_for())

    def test_blank_settings_use_the_defaults(self):
        (self.dir / "workflows" / "generation" / f"{config.WORKFLOW_KINDS['generation'].default}.json").write_text("{}")
        with patch.object(config, "LLM_IMAGE_WORKFLOW", ""), patch.object(config, "LLM_EDIT_WORKFLOW", ""):
            self.assertEqual((image_tools.generate_workflow(), image_tools.edit_workflow()),
                             (config.WORKFLOW_KINDS["generation"].default, "qwen"))


class SeveralPicturesTests(_Several):
    def tools(self, *pictures):
        return image_tools.ImageTools([{"role": "user", "content": "", "attachments": list(pictures)}],
                                      threading.Event(), print)

    def propose(self, tools, others, prompt="Put the dog from <image2> beside the cat in <image1>"):
        return tools.run("edit_image", json.dumps({"image": "cat.png", "others": others, "prompt": prompt}))

    def offered(self, tools):
        return tools.definitions[-1]["function"]["parameters"]["properties"].get("others")

    def test_offered_only_with_slots_and_pictures(self):
        tools = self.tools(PIC, DOG, HAT)
        self.assertEqual(self.offered(tools)["maxItems"], 2)
        self.assertIn("up to 3 pictures", tools.instructions)
        alone = self.tools(PIC)
        self.template.write_text('"<REFERENCE_IMAGE_3>"')        # slot 2 is missing
        for tools in (alone, self.tools(PIC, DOG)):
            self.assertIsNone(self.offered(tools))
            self.assertNotIn("<image1>", tools.instructions)
            self.assertIn("Error: an edit can use 1", self.propose(tools, ["dog.png"]))

    def test_the_step_keeps_their_order(self):
        tools = self.tools(DOG, PIC)
        self.assertIn("not made yet", self.propose(tools, [" DOG.png"]))
        self.assertIn("not made yet", self.propose(tools, "dog.png", "Put the dog from <image2> beside the cat"))
        for step in tools.steps:
            self.assertEqual({k: step[k] for k in PAIR}, PAIR)
        self.assertIn("not made yet", self.propose(tools, [], "Make it blue"))
        self.assertNotIn("others", tools.steps[-1])

    def test_refusals(self):
        gone = {**PIC, "url": "/references-file/gone.png", "name": "old.png"}
        tools = self.tools(PIC, DOG, gone)
        for others, prompt, why in (
                (["bird.png"], "<image1> <image2>", "no such picture as bird.png"),
                ([3], "<image1> <image2>", "no such picture"),
                (["old.png"], "<image1> <image2>", "old.png is no longer there"),
                (["cat.png"], "<image1> <image2>", "given twice"),
                (["dog.png"], "Add the dog to <image1>", "<image2> for dog.png"),
                (["dog.png"], "<image1> <image2> <image3>", "no others"),
                (["dog.png", "hat.png"], "<image1> <image2> <image3>", "2 picture(s) at most"),
                ([], "Add the dog from <image2>", "aren't in `others`")):
            result = self.propose(tools, others, prompt)
            self.assertTrue(result.startswith("Error"), result)
            self.assertIn(why, result)
        self.assertFalse([s for s in tools.steps if s["kind"] == "image"])

    def request(self):
        return image_tools.request_for({**STEP, **PAIR}, "x", "box:1", "unix")

    def copies(self):
        return list((self.dir / ".inpaint-inputs").glob("*"))

    def test_the_request(self):
        request = self.request()
        self.assertEqual(request.input_image, self.refs / "a.png")
        self.assertEqual(request.references.images[:3], (None, self.refs / "dog.png", None))
        self.assertEqual(request.temporary_files, ())

    def test_large_ones_are_shrunk_and_the_copies_listed(self):
        for name in ("a", "dog"):
            Image.new("RGB", (4096, 2048)).save(self.refs / f"{name}.png")
        request = self.request()
        sizes = []
        for path in (request.input_image, request.references.images[1]):
            with Image.open(path) as image:
                sizes.append(image.size)
        self.assertEqual(sizes, [(2048, 1024), (1024, 512)])
        self.assertEqual(set(request.temporary_files), set(self.copies()))

    def test_one_that_is_gone_leaves_no_copies(self):
        Image.new("RGB", (4096, 2048)).save(self.refs / "a.png")
        (self.refs / "dog.png").unlink()
        with self.assertRaisesRegex(image_tools.ApiError, "no longer there .dog.png") as caught:
            self.request()
        self.assertEqual((caught.exception.status, self.copies()), (404, []))

    def test_a_template_that_lost_its_slots(self):
        self.template.write_text("{}")
        with self.assertRaisesRegex(image_tools.ApiError, "that many"):
            self.request()

    def test_the_model_is_told_of_them(self):
        self.chat({**STEP, **PAIR}, attachments=[PIC, DOG])
        self.ask(CHAT, text="bluer")
        self.assertIn("[You proposed an edit of cat.png with dog.png. The user", str(self.asked[0][1][-1]["content"]))


class RequestTests(_Images):
    def test_a_new_picture(self):
        request = image_tools.request_for(STEP, "a dog <lora:mine:0.5>", "box:1", "windows")
        self.assertEqual((request.prompt, request.width, request.height, request.workflow_name),
                         ("a dog", 1344, 768, "krea/t2i.json@int8"))
        self.assertEqual(request.loras, [("mine", "0.5"), ("krea2/style", "1")])
        self.assertIsNone(request.input_image)
        again = image_tools.request_for(STEP, "a dog <lora:krea2/style:0.2>", "box:1", "windows")
        self.assertEqual(again.loras, [("krea2/style", "0.2")])

    def edit(self, url=PIC["url"]):
        step = {"kind": "image", "id": "e", "prompt": "", "files": [], "source": {"url": url, "name": "x"}}
        return image_tools.request_for(step, "Make it blue", "box:1", "unix")

    def test_an_edit(self):
        request = self.edit()
        self.assertEqual((request.input_image, request.temporary_files, request.loras, request.width),
                         (self.refs / "a.png", (), [], None))
        self.assertEqual(request.workflow_dir, self.dir / "workflows" / "image2image")

    def test_a_large_photo_is_turned_and_shrunk_into_a_copy(self):
        exif = Image.Exif()
        exif[0x0112] = 6                            # the camera was held sideways
        Image.new("RGB", (4096, 2048)).save(self.refs / "big.jpg", exif=exif)
        request = self.edit("/references-file/big.jpg")
        self.assertEqual(request.temporary_files, (request.input_image,))
        self.assertEqual(request.input_image.parent, self.dir / ".inpaint-inputs")
        with Image.open(request.input_image) as small:
            self.assertEqual(small.size, (1024, 2048))
        self.assertTrue((self.refs / "big.jpg").exists())

    def test_a_source_that_is_gone_or_broken(self):
        (self.refs / "bad.png").write_bytes(b"no")
        for url, message in (("/references-file/bad.png", "could not be read"),
                             ("/images/gone.png", "no longer there")):
            with self.assertRaisesRegex(image_tools.ApiError, message):
                self.edit(url)


class MakingTests(_Images):
    def test_the_picture_is_saved_with_the_chat(self):
        self.chat(STEP, settings={"server": {"address": "other:2", "os": "windows"}})
        done = self.make(prompt=" a black cat ")
        files = [{"kind": "image", "url": "/images/out1.png", "name": "picture-1.png"}]
        self.assertEqual((done["type"], done["files"]), ("done", files))
        self.assertEqual(self.steps(), [{**STEP, "prompt": "a black cat", "files": files}])
        self.assertEqual((self.runs[0].server_address, self.runs[0].server_os), ("other:2", "windows"))
        self.assertEqual(self.make()["files"][0]["name"], "picture-2.png")
        self.assertEqual(len(self.steps()[0]["files"]), 2)

    def test_bad_requests(self):
        self.chat(STEP)
        self.assertEqual(self.make(prompt=" ", status=400), "An id and a prompt are required")
        self.assertEqual(self.make(prompt="<lora:x:1>", status=400), "A prompt is required")
        self.make("nope", status=404)
        self.make(name="no-chat", status=404)
        self.assertEqual(self.runs, [])

    def test_loading_the_chat_finds_it_and_it_is_made_once_at_a_time(self):
        self.chat(STEP, {**STEP, "id": "p2"})
        started, release = self.hold_core()
        job = self.make(prompt="a dog <lora:x:1>", wait=False)
        started.wait(5)
        active, = self.client.get(f"/api/chats/{CHAT}").get_json()["active_images"]
        self.assertEqual((active["id"], active["prompt"], gs.jobs[active["job_id"]] is job),
                         ("p1", "a dog <lora:x:1>", True))
        self.assertIn("already", self.make(status=409))
        other = self.make("p2", wait=False)
        release.set()
        for each in (job, other):
            self.assertEqual(self.finish(each)["type"], "done")
        self.assertEqual(self.client.get(f"/api/chats/{CHAT}").get_json()["active_images"], [])

    def test_a_failure_changes_nothing(self):
        def core(_cancel):
            raise ValueError("no LoRA")
        self.chat(STEP)
        self.core = core
        self.assertEqual(self.make(), {"type": "error", "message": "no LoRA"})
        self.assertEqual(self.steps(), [STEP])

    def test_renamed_meanwhile(self):
        self.chat(STEP)
        started, release = self.hold_core()
        job = self.make(wait=False)
        started.wait(5)
        self.client.post("/api/chats/rename", json={"from": CHAT, "to": "mine"})
        release.set()
        self.finish(job)
        self.assertEqual(len(self.steps("mine")[0]["files"]), 1)

    def test_deleted_meanwhile(self):
        self.chat(STEP)
        started, _ = self.hold_core()
        job = self.make(wait=False)
        started.wait(5)
        job["prompt_id"] = "pid"
        with patch.object(gs, "ComfyServer") as comfy:
            self.client.delete(f"/api/chats/{CHAT}?media=1")
        comfy.return_value.interrupt.assert_called_once_with("pid")
        self.assertEqual(self.finish(job)["type"], "cancelled")
        self.assertIsNone(self.doc(CHAT))

    def test_deleted_just_as_it_finishes(self):
        self.chat(STEP)
        self.core = lambda _cancel: self.client.delete(f"/api/chats/{CHAT}?media=1")
        self.assertEqual(self.make()["type"], "cancelled")
        self.assertEqual(list(self.dir.glob("out*")), [])

    def test_deleting_the_chat_deletes_its_pictures_unless_shared(self):
        self.chat(STEP)
        self.make()
        self.make()
        shared = {**STEP, "files": [{"kind": "image", "url": "/images/out2.png", "name": "x.png"}]}
        python = {"kind": "python", "files": [{"kind": "image", "url": "/references-file/out1.png", "name": "c"}]}
        self.chat(shared, python, name="other")
        preview = self.client.get(f"/api/chats/{CHAT}/delete-preview").get_json()
        self.assertEqual(preview, {"media": 1, "shared": 1})
        self.client.delete(f"/api/chats/{CHAT}?media=1")
        self.assertEqual([p.name for p in self.dir.glob("out*")], ["out2.png"])


class NextTurnTests(_Images):
    def test_the_model_sees_what_became_of_its_proposals(self):
        self.chat(STEP, {**STEP, "id": "p2", "source": {"url": PIC["url"], "name": "cat.png"}},
                  attachments=[PIC])
        self.make()
        self.proposes(("edit_image", {"image": "picture-1.png", "prompt": "Make it blue"}))
        self.ask(CHAT, text="bluer")
        system, _, _, _, _, answer, question = self.asked[0][1]
        self.assertEqual(answer["content"], "Here")
        self.assertEqual([part["type"] for part in question["content"]], ["image_url", "text"])
        self.assertEqual(question["content"][-1]["text"],
                         "[You proposed a picture. The user had it made: picture-1.png. The prompt: a cat]\n"
                         "[You proposed an edit of cat.png. The user has not had it made. The prompt: a cat]\n"
                         "bluer")
        self.assertIn("oldest first: cat.png, picture-1.png.", system["content"])
        self.assertEqual(self.doc(CHAT)["messages"][3]["steps"][0]["source"],
                         {"url": "/images/out1.png", "name": "picture-1.png"})

    def test_its_past_proposals_are_sent_as_calls(self):
        edit = {**STEP, "id": "p2", **PAIR}
        del edit["shape"]
        turns = [{"role": "user", "content": "draw"},
                 {"role": "assistant", "content": "Here", "steps": [STEP, edit]},
                 {"role": "user", "content": "bluer"}]
        _, _, called, *results, answer, _ = llm_chats.basalt_messages("", turns, calls=True)
        self.assertEqual([(c["id"], c["function"]["name"], json.loads(c["function"]["arguments"]))
                          for c in called["tool_calls"]],
                         [("p1", "generate_image", {"prompt": "a cat", "shape": "wide"}),
                          ("p2", "edit_image", {"image": "cat.png", "prompt": "a cat", "others": ["dog.png"]})])
        self.assertEqual([(r["role"], r["tool_call_id"]) for r in results], [("tool", "p1"), ("tool", "p2")])
        self.assertEqual(answer, {"role": "assistant", "content": "Here"})
        self.assertEqual(len(llm_chats.basalt_messages("", turns)), 4)

    def test_answers_that_claim_a_proposal(self):
        tools = image_tools.ImageTools([], threading.Event(), print)
        for text, claims in (("The mug turns yellow. Press the button to generate it.", True),
                             ("I've proposed a red mug.", True), ("I\u2019ve now proposed it.", True),
                             ("His shirt has a button.", False), ("What colour should it be?", False)):
            self.assertEqual(tools.claims(text), claims, text)
        tools.run("generate_image", '{"prompt": "a mug"}')
        self.assertFalse(tools.claims("Press the button to make it."))

    def test_a_model_that_cannot_see_is_asked_without_them(self):
        def answer(messages, _cancel, _on_delta):
            if any(isinstance(m["content"], list) for m in messages):
                raise basalt.RefusedError("no image input")
            return "fine"
        self.chat(STEP)
        self.make()
        self.answer = answer
        self.assertEqual(self.finish(self.ask(CHAT, text="so?"))["text"], "fine")
        self.assertIn("[image no longer available: picture-1.png]", self.asked[-1][1][-1]["content"])

    def test_names_do_not_change_when_a_picture_is_made_late(self):
        later = {"role": "user", "content": "", "attachments": [{**PIC, "name": "picture-1.png"}]}
        self.chat(STEP)
        doc = self.doc(CHAT)
        doc["messages"] += [later, {"role": "assistant", "content": "ok"}]
        (self.dir / "sessions" / f"{CHAT}.json").write_text(json.dumps(doc))

        def names():
            return [n for n, _ in llm_chats.named_files(self.doc(CHAT)["messages"])]
        self.assertEqual(names(), ["picture-1.png"])
        self.assertEqual(self.make()["files"][0]["name"], "picture-2.png")
        self.assertEqual(names(), ["picture-2.png", "picture-1.png"])
        # And one attached afterwards gives way.
        self.assertEqual([n for n, _ in llm_chats.named_files(
            [*self.doc(CHAT)["messages"], {"attachments": [{**PIC, "name": "Picture-2.png"}]}])][-1],
            "Picture-2-2.png")

    def test_a_question_waits_for_the_chats_picture_and_sees_it(self):
        self.chat(STEP)
        started, release = self.hold_core()
        picture = self.make(wait=False)
        started.wait(5)
        turn = self.ask(CHAT, text="bluer", wait=False)
        deadline = time.time() + 5
        while "Waiting for the picture" not in "".join(turn["channel"].snapshot()) and time.time() < deadline:
            time.sleep(0.005)
        self.assertEqual(self.asked, [])
        release.set()
        self.finish(picture)
        self.assertEqual(self.finish(turn)["type"], "done")
        self.assertEqual(self.asked[0][1][-1]["content"][0]["type"], "image_url")
        self.assertEqual(len(self.doc(CHAT)["messages"]), 4)

    def test_stop_while_waiting(self):
        self.chat(STEP)
        started, release = self.hold_core()
        picture = self.make(wait=False)
        started.wait(5)
        turn = self.ask(CHAT, text="bluer", wait=False)
        turn["cancel"].set()
        self.assertEqual(self.finish(turn)["type"], "cancelled")
        release.set()
        self.assertEqual(self.finish(picture)["type"], "done")


class GpuTests(_Images):
    """With the real gpu_engine, and engines that only say what was asked of them."""

    def setUp(self):
        super().setUp()
        self.loaded = "comfy"
        def unload(_host):
            self.assertEqual(gpu_engine._host("box").requests, 0, "the LLM is still answering")
            self.loaded = None
            return True
        for p in (patch.object(gpu_engine, "llm_session", LLM_SESSION),
                  patch.object(gpu_engine, "_hosts", {}), patch.object(gpu_engine, "POLL_SECONDS", 0.01),
                  patch.object(catalogue, "server_catalogue_with_default", return_value=[{"host": "box", "port": 1}]),
                  patch.object(basalt, "state", lambda _h: "loaded"), patch.object(basalt, "unload", unload),
                  patch.object(server_status, "probe_comfy", lambda _a: {"reachable": True}),
                  patch.object(server_status, "probe_tray", lambda _h, engine="comfy": {"reachable": True, "running": True})):
            p.start()
            self.addCleanup(p.stop)
        self.core = lambda cancel: gpu_engine.ensure_comfy("box:1", cancel, lambda _m: None)

    def test_a_click_during_an_answer_waits_for_its_end(self):
        self.chat(STEP, settings={"server": {"address": "box:1", "os": "unix"}})
        started, release = self.hold()
        turn = self.ask(CHAT, text="tell me more", wait=False)
        started.wait(5)
        picture = self.make(wait=False)
        time.sleep(0.05)
        self.assertEqual((picture["status"], self.made), ("running", 0))
        release.set()
        self.assertEqual(self.finish(turn)["type"], "done")
        self.assertEqual(self.finish(picture)["type"], "done")
        self.assertEqual((self.made, self.loaded), (1, None))
        self.assertEqual(len(self.steps()[0]["files"]), 1)


if __name__ == "__main__":
    unittest.main()
