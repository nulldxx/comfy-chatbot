"""Proposing pictures in an LLM chat, and the ComfyUI run that makes one. See ADR/llm-images.md.

A tool call only records a proposal: the GPU is the LLM's until its answer ends, so waiting for
a picture there would never finish. The user's click makes it (generation_service.start_llm_image).

Never log a prompt: the log is not encrypted.
"""

import logging
import uuid

from comfy_chatbot import catalogue, config, llm_chats
from comfy_chatbot.generation_pipeline import GenerationRequest
from comfy_chatbot.image_store import resolve_reference
from comfy_chatbot.llm_tools import ToolSet
from comfy_chatbot.services.errors import ApiError

log = logging.getLogger("comfy_chatbot.app")

# In one answer.
MAX_PROPOSALS = 4
MAX_PROMPT_CHARS = 6000
# About a megapixel each, where Krea 2 is quick and good. Multiples of 16.
SHAPES = {"square": (1024, 1024), "landscape": (1216, 912), "portrait": (912, 1216),
          "wide": (1344, 768), "tall": (768, 1344)}
# An edit comes out at the size of its source, and Qwen-Image 2.1 is made for up to this.
MAX_EDIT_SIDE = 2048
# Only for an edit template that has <DENOISE>, as the chat's ✨ button has it. Qwen's hasn't.
EDIT_DENOISE = 0.30

GENERATE = {"type": "function", "function": {
    "name": "generate_image",
    "description": "Propose a new picture, made from a text prompt. The user sees the prompt with a "
                   "button that makes it.",
    "parameters": {"type": "object", "required": ["prompt"], "properties": {
        "prompt": {"type": "string", "description": "The complete prompt for the image model"},
        "shape": {"type": "string", "enum": list(SHAPES), "description":
                  "square (1:1), landscape (4:3), portrait (3:4), wide (16:9) or tall (9:16)"}}}}}
EDIT = {"type": "function", "function": {
    "name": "edit_image",
    "description": "Propose a changed version of a picture in this chat. The user sees the "
                   "instruction with a button that makes it. The original is kept.",
    "parameters": {"type": "object", "required": ["image", "prompt"], "properties": {
        "image": {"type": "string", "description": "The picture's name"},
        "prompt": {"type": "string", "description": "The complete edit instruction for the image model"}}}}}

ABOUT = (
    "You can propose pictures, which an image model makes when the user presses a button. Do so when "
    "the user asks for a picture or for a change to one, not to decorate an answer. You won't see "
    "the picture in this answer, so never say that it is made. The image model sees only your "
    "prompt and none of this conversation: put everything it needs in the prompt, and turn words "
    "such as \"her\", \"the same place\" or \"like before\" into descriptions. If the user wants a "
    "picture changed that hasn't been made, propose it again with a better prompt.")
# From Krea's own guide for writing prompts with an LLM (krea-ai/krea-2, docs/expansion.txt).
GENERATE_GUIDE = (
    "Prompts for generate_image: one paragraph of plain descriptive English, not a list of tags. "
    "First the medium and style (photograph, watercolour, 3D render…), keeping to one the user "
    "names; then each subject with its own look, pose and action; then the setting, the composition "
    "and camera (framing, angle, lens), the lighting, and the palette and texture. Be concrete about "
    "what is seen. Long, detailed prompts work best, but keep to the request: add no people, animals "
    "or objects that the user didn't ask for or clearly imply, and only polish a request that is "
    "detailed already. Say what is there, never what isn't, as there is no negative prompt: \"a plain "
    "white background\", not \"no clutter\". Treat people with dignity. Put words that should appear in "
    "the picture in double quotes, few of them, and say where they are and how they look.")
# From Qwen's own edit guide (QwenLM/Qwen-Image-2.1, prompt_rewrite/prompts/system_prompt_edit.txt).
EDIT_GUIDE = (
    "Prompts for edit_image: look at the picture first, and mention only what you can see in it. "
    "Write one paragraph that starts with what to do (\"Replace the…\", \"Turn the sky…\"), not a "
    "description of the finished picture. Call the picture \"the image\". Change only what the user "
    "asked for, but say it strongly and exactly enough that the change is unmistakable: turn vague "
    "words into colours, materials, light and positions. Then say what stays unchanged, naming it by "
    "kind and place without describing how it looks, as a described thing gets redrawn. Unless they "
    "are what should change, always keep people's faces and identity, the framing, and the medium. "
    "For words in the picture, quote the old and the new ones exactly, in double quotes. If the user "
    "wants the subject in a whole new scene, describe the scene, its light and its composition in "
    "full, and keep the subject's identity. Leave out sizes and proportions.")


def _workflow(kind, wanted):
    """The template for ``kind`` if it is there, else None."""
    entry = config.WORKFLOW_KINDS[kind]
    name = wanted or entry.default or next(iter(catalogue.list_workflows(kind)), None)
    if not name:
        return None
    try:
        catalogue.resolve_workflow_path(entry.directory, name)
    except FileNotFoundError:
        if wanted:
            log.warning("LLM chats can't use the %s workflow %s: it isn't there", kind, wanted)
        return None
    return name


def generate_workflow():
    return _workflow("generation", config.LLM_IMAGE_WORKFLOW)


def edit_workflow():
    return _workflow("image2image", config.LLM_EDIT_WORKFLOW)


class ImageTools(ToolSet):
    """Takes proposals for one answer. Its ``steps`` are {kind: "image", id, prompt, files: []}
    with ``shape``, or for an edit ``source``, {url, name}. llm_chats.add_images fills ``files``.
    It never asks for permission: a proposal uses nothing, and the user presses a button for more.
    """

    ability = "images"

    def __init__(self, messages, cancel_event, on_progress):
        super().__init__(cancel_event, on_progress)
        pictures = {name.lower(): (name, item) for name, item in llm_chats.named_files(messages)
                    if item["kind"] == "image"}
        self._pictures = {key: found for key, found in pictures.items() if llm_chats.stored_file(found[1])}
        self._gone = pictures.keys() - self._pictures.keys()
        self._generates = generate_workflow() is not None
        self._edits = bool(self._pictures) and edit_workflow() is not None
        self.definitions = [*([GENERATE] if self._generates else []), *([EDIT] if self._edits else [])]

    def __bool__(self):
        return bool(self.definitions)

    def _names(self):
        return ", ".join(name for name, _ in self._pictures.values())

    def _cannot_edit(self):
        """For the model to pass on, when the chat has pictures but none can be edited."""
        if self._edits or not (self._pictures or self._gone):
            return []
        why = ("the server has no workflow for it" if self._pictures
               else "the files of this chat's pictures are no longer there")
        return [f"You can't edit pictures in this chat, because {why}. If the user asks for that, tell them so."]

    @property
    def instructions(self):
        return "\n".join([
            ABOUT, *([GENERATE_GUIDE] if self._generates else []),
            *([f"{EDIT_GUIDE} The pictures in this chat, oldest first: {self._names()}. If the user "
               "doesn't say which, they mean the newest."] if self._edits else []),
            *self._cannot_edit()])

    def card(self, _name, _arguments):
        return None

    def call(self, name, arguments):
        prompt = arguments.get("prompt")
        # Which LoRAs are used is the server's and the user's business.
        prompt = catalogue.parse_loras_from_prompt(prompt)[0] if isinstance(prompt, str) else ""
        if not prompt:
            return f"Error: {name} needs a prompt"
        if len(prompt) > MAX_PROMPT_CHARS:
            return f"Error: the prompt is longer than {MAX_PROMPT_CHARS} characters"
        if len(self.steps) >= MAX_PROPOSALS:
            return "Error: no more pictures can be proposed in this answer"
        step = {"kind": "image", "id": uuid.uuid4().hex, "prompt": prompt, "files": []}
        if name == "edit_image":
            wanted = arguments.get("image")
            found = self._pictures.get(wanted.strip().lower()) if isinstance(wanted, str) else None
            if isinstance(wanted, str) and wanted.strip().lower() in self._gone:
                return f"Error: the file of {wanted.strip()} is no longer there. These can be edited: {self._names()}"
            if found is None:
                return f"Error: there is no such picture. These can be edited: {self._names()}"
            step["source"] = {"url": found[1]["url"], "name": found[0]}
        else:
            shape = arguments.get("shape")
            step["shape"] = shape if isinstance(shape, str) and shape in SHAPES else "square"
        self.steps.append(step)
        return ("The picture is not made yet. Your prompt is shown to the user under your answer, with "
                "a button that makes the picture. Now finish your answer with a sentence or two about "
                "what you propose. Don't repeat the prompt, and don't say that the picture is ready.")


def _edit_source(url):
    """(path, temporary) of the picture to edit: itself, or a smaller copy if it is too big."""
    from PIL import Image, ImageOps
    try:
        path = resolve_reference(url, config.IMAGE_EXTS)
    except ApiError as e:
        raise ApiError("The picture to edit is no longer there", 404) from e
    try:
        with Image.open(path) as image:
            if max(image.size) <= MAX_EDIT_SIDE:
                return path, False
            small = ImageOps.exif_transpose(image)
            small.thumbnail((MAX_EDIT_SIDE, MAX_EDIT_SIDE))
            if small.mode not in ("RGB", "RGBA"):
                small = small.convert("RGBA" if "transparency" in image.info else "RGB")
            config.INPAINT_INPUTS_DIR.mkdir(parents=True, exist_ok=True)
            out = config.INPAINT_INPUTS_DIR / f"edit_{uuid.uuid4().hex}.png"
            small.save(out)
            return out, True
    except (OSError, ValueError, Image.DecompressionBombError) as e:
        raise ApiError("The picture to edit could not be read") from e


def request_for(step, prompt, server_address, server_os):
    """The GenerationRequest that makes the proposal ``step`` with ``prompt``, which the user may
    have changed, LoRA tags included."""
    prompt, loras = catalogue.parse_loras_from_prompt(prompt)
    if not prompt:
        raise ApiError("A prompt is required")
    if "source" in step:
        kind, workflow = "image2image", edit_workflow()
    else:
        kind, workflow = "generation", generate_workflow()
        names = {name for name, _ in loras}
        loras += [lora for lora in catalogue.parse_loras_from_prompt(config.LLM_IMAGE_LORAS)[1]
                  if lora[0] not in names]
    if workflow is None:
        raise ApiError(f"No {config.WORKFLOW_KINDS[kind].label} workflows available")
    if "source" in step:
        path, temporary = _edit_source(step["source"]["url"])
        fields = {"input_image": path, "cleanup_input_image": temporary, "denoise": EDIT_DENOISE}
    else:
        fields = dict(zip(("width", "height"), SHAPES.get(step.get("shape"), SHAPES["square"]),
                          strict=True))
    return GenerationRequest(prompt, loras, server_address, server_os, workflow,
                             workflow_dir=config.WORKFLOW_KINDS[kind].directory, **fields)
