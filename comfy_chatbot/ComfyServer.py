"""
ComfyUI Server Interface Module
Provides a Python interface to ComfyUI server for workflow execution.
"""

import sys
import json
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import quote
import requests


class JobCancelled(Exception):
    """Raised when a job is cancelled while polling for completion."""


class JobRetry(Exception):
    """Raised when the current shot is asked to retry while polling.

    Unlike JobCancelled (which aborts the whole run), this aborts only the
    in-flight generation so the caller can re-run the same prompt.
    """


# Declared node output types, keyed (server, class_type). Module-level rather than
# per-instance because a ComfyServer is constructed per job, so an instance cache would
# re-fetch every time; keyed on the address too because two ComfyUI hosts can run
# different custom-node builds. Node definitions don't change while ComfyUI is running.
_OBJECT_INFO_CACHE = {}
_NODE_INPUTS_SEEN: set = set()     # (server, class_type, input) known to exist
_OBJECT_INFO_LOCK = threading.Lock()


class ComfyServer:
    """Main interface to ComfyUI server."""

    def __init__(self, server="192.168.1.135:8000"):
        """
        Initialize ComfyUI server connection.

        Args:
            server: Server address in format "host:port"
        """
        self.server = server
        self.client_id = str(uuid.uuid4())

    def load_workflow(self, workflow_path):
        """
        Load and parse workflow JSON file.

        Args:
            workflow_path: Path to workflow JSON file

        Returns:
            dict: Parsed workflow data

        Raises:
            FileNotFoundError: If workflow file doesn't exist
            json.JSONDecodeError: If workflow file contains invalid JSON
        """
        try:
            with open(workflow_path, 'r') as f:
                workflow = json.load(f)
            return workflow
        except FileNotFoundError:
            raise FileNotFoundError(f"Workflow file not found: {workflow_path}") from None
        except json.JSONDecodeError as e:
            raise json.JSONDecodeError(f"Invalid JSON in workflow file: {e}", e.doc, e.pos) from e

    def convert_ui_to_api_format(self, workflow):
        """
        Convert ComfyUI UI format workflow to API format.

        Args:
            workflow: Workflow dict in UI or API format

        Returns:
            dict: Workflow in API format
        """
        # Check if already in API format (flat dict with node IDs as keys)
        # or UI format (has 'nodes' array)
        if "nodes" not in workflow:
            # Already in API format
            return workflow

        api_workflow = {}

        # Build link lookup table
        link_map = {}
        if "links" in workflow:
            for link in workflow["links"]:
                # Link format: [link_id, source_node_id, source_slot, target_node_id, target_slot, type]
                link_id = link[0]
                source_node_id = str(link[1])
                source_slot = link[2]
                link_map[link_id] = [source_node_id, source_slot]

        # Convert each node
        for node in workflow["nodes"]:
            node_id = str(node["id"])

            # Skip certain node types that are UI-only
            node_type = node.get("type", "")
            if node_type in ["PrimitiveNode"]:
                # These are special UI nodes that feed values to other nodes
                continue

            # Build the API node structure
            api_node = {
                "class_type": node_type,
                "inputs": {}
            }

            # Get widget values that aren't connected to inputs
            widget_values = node.get("widgets_values", [])
            widget_idx = 0

            # Process inputs
            if "inputs" in node:
                for inp in node["inputs"]:
                    input_name = inp["name"]

                    # Check if this input is connected via a link
                    if "link" in inp and inp["link"] is not None:
                        link_id = inp["link"]
                        if link_id in link_map:
                            api_node["inputs"][input_name] = link_map[link_id]
                    # Otherwise, check if it has a widget value
                    elif "widget" in inp:
                        # This input has a widget, use widget_values
                        if widget_idx < len(widget_values):
                            api_node["inputs"][input_name] = widget_values[widget_idx]
                            widget_idx += 1

            api_workflow[node_id] = api_node

        return api_workflow

    def submit_workflow(self, workflow):
        """
        Submit workflow to ComfyUI server.

        Args:
            workflow: Workflow dict in API format

        Returns:
            str: Prompt ID for tracking execution

        Raises:
            requests.exceptions.RequestException: On connection error
            RuntimeError: On server error response
        """
        url = f"http://{self.server}/prompt"
        payload = {
            "prompt": workflow,
            "client_id": self.client_id
        }

        try:
            response = requests.post(url, json=payload, timeout=30)

            # Check for error response
            if response.status_code != 200:
                try:
                    error_data = response.json()
                    raise RuntimeError(
                        f"Error submitting workflow: {response.status_code}\n"
                        f"Server response: {json.dumps(error_data, indent=2)}"
                    )
                except json.JSONDecodeError:
                    raise RuntimeError(
                        f"Error submitting workflow: {response.status_code}\n"
                        f"Server response: {response.text}"
                    ) from None

            result = response.json()

            if "prompt_id" in result:
                return result["prompt_id"]
            else:
                raise RuntimeError(f"Unexpected response format: {result}")

        except requests.exceptions.RequestException as e:
            raise requests.exceptions.RequestException(f"Error connecting to server: {e}") from e

    def poll_status(self, prompt_id, timeout=600, callback=None, cancel_event=None,
                    retry_event=None):
        """
        Poll workflow execution status until completion or timeout.

        Args:
            prompt_id: Prompt ID returned from submit_workflow
            timeout: Maximum wait time in seconds
            callback: Optional callback function for status updates
            cancel_event: Optional threading.Event; when set, polling aborts
            retry_event: Optional threading.Event; when set, aborts only this
                poll (so the caller can re-run the same prompt) via JobRetry

        Returns:
            dict: Completed prompt data with outputs

        Raises:
            TimeoutError: If execution exceeds timeout
            RuntimeError: If execution fails
            JobCancelled: If cancel_event is set during polling
            JobRetry: If retry_event is set during polling
        """
        url = f"http://{self.server}/history/{prompt_id}"
        start_time = time.time()
        last_status = None

        while True:
            if cancel_event is not None and cancel_event.is_set():
                raise JobCancelled()

            # Checked at the loop top so it fires within ~2s (the sleep below)
            # even while the server is unreachable and polls keep erroring out.
            if retry_event is not None and retry_event.is_set():
                raise JobRetry()

            # Check timeout
            elapsed = time.time() - start_time
            if elapsed > timeout:
                raise TimeoutError(f"Timeout after {timeout} seconds")

            try:
                response = requests.get(url, timeout=10)
                response.raise_for_status()
                history = response.json()

                # Check if prompt_id exists in history
                if prompt_id in history:
                    prompt_data = history[prompt_id]

                    # Check for completion
                    if "outputs" in prompt_data:
                        return prompt_data

                    # Check for errors
                    if "status" in prompt_data:
                        status = prompt_data["status"]
                        if "status_str" in status:
                            status_str = status["status_str"]
                            if status_str != last_status:
                                if callback:
                                    callback(f"Status: {status_str}")
                                last_status = status_str

                            if status_str == "error":
                                error_msg = status.get("messages", ["Unknown error"])
                                raise RuntimeError(f"Execution error: {error_msg}")

                # Wait before next poll
                time.sleep(2)
                if callback:
                    callback(".")

            except requests.exceptions.RequestException as e:
                if callback:
                    callback(f"\nPolling error: {e}")
                time.sleep(2)

    # Output node result keys we know how to download. ComfyUI puts still images
    # under "images"; video/animation nodes (e.g. VHS_VideoCombine) put their
    # results under "gifs", and some nodes use "videos". They all share the same
    # {filename, subfolder, type} shape, so we treat them uniformly.
    OUTPUT_RESULT_KEYS = ("images", "gifs", "videos")

    def get_output_images(self, prompt_data):
        """
        Extract output media (images or videos) from completed prompt data.

        Args:
            prompt_data: Completed prompt data from poll_status

        Returns:
            list: List of dicts with media info (filename, subfolder, type)
        """
        images = []

        if "outputs" not in prompt_data:
            return images

        outputs = prompt_data["outputs"]

        # Iterate through all output nodes, collecting every known result kind.
        for node_output in outputs.values():
            for key in self.OUTPUT_RESULT_KEYS:
                for item in node_output.get(key, []):
                    filename = item["filename"]
                    item_type = item.get("type", "output")

                    # Skip temporary/preview results
                    if "_temp_" in filename or item_type == "temp":
                        continue

                    images.append({
                        "filename": filename,
                        "subfolder": item.get("subfolder", ""),
                        "type": item_type
                    })

        return images

    def download_image(self, filename, subfolder, img_type, output_path):
        """
        Download a single image from ComfyUI server.

        Args:
            filename: Image filename
            subfolder: Image subfolder on server
            img_type: Image type (output, temp, etc.)
            output_path: Directory path to save image

        Returns:
            Path: Path to downloaded file, or None on error
        """
        params = {
            "filename": filename,
            "subfolder": subfolder,
            "type": img_type
        }

        url = f"http://{self.server}/view"

        try:
            response = requests.get(url, params=params, timeout=30)
            response.raise_for_status()

            # Save image
            output_file = Path(output_path) / filename
            with open(output_file, 'wb') as f:
                f.write(response.content)

            return output_file
        except Exception as e:
            print(f"Error downloading {filename}: {e}", file=sys.stderr)
            return None

    def upload_image(self, image_path, subfolder="", overwrite=True):
        """
        Upload an image to the ComfyUI server's input folder.

        Used to feed a previously generated image into a workflow (e.g. via a
        LoadImage node whose `image` input is a <INPUT_IMAGE> placeholder).

        Args:
            image_path: Path to the local image file to upload
            subfolder: Optional subfolder within the server's input folder
            overwrite: Overwrite an existing file with the same name

        Returns:
            str: The name to reference the image by in a LoadImage node
                 (prefixed with the subfolder if the server stored it in one)

        Raises:
            requests.exceptions.RequestException: On connection/HTTP error
        """
        return self.upload_media(image_path, subfolder=subfolder,
                                 overwrite=overwrite, content_type="image/png")

    # Map a file extension to the multipart content-type ComfyUI expects. ComfyUI's
    # /upload/image route accepts images, video and audio and routes by extension into
    # its input folder, so the same call serves LoadImage / video / LoadAudio nodes.
    _MEDIA_CONTENT_TYPES = {
        ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
        ".webp": "image/webp", ".gif": "image/gif",
        ".mp4": "video/mp4", ".webm": "video/webm",
        ".mp3": "audio/mpeg", ".wav": "audio/wav", ".flac": "audio/flac",
        ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".aac": "audio/aac",
    }

    def upload_media(self, media_path, subfolder="", overwrite=True, content_type=None):
        """Upload an image, video or audio file to ComfyUI's input folder.

        Generalises upload_image beyond images so reference video/audio (MiniMax H3
        R2V) can be fed to LoadAudio / video-loader nodes. The content-type is picked
        from the file extension unless overridden; the form field stays ``image`` and
        the route stays /upload/image — ComfyUI routes by extension regardless.

        Returns the name to reference the file by in a loader node (prefixed with the
        subfolder if the server stored it in one).
        """
        media_path = Path(media_path)
        if content_type is None:
            content_type = self._MEDIA_CONTENT_TYPES.get(
                media_path.suffix.lower(), "application/octet-stream"
            )
        url = f"http://{self.server}/upload/image"
        data = {"overwrite": "true" if overwrite else "false"}
        if subfolder:
            data["subfolder"] = subfolder
        try:
            with open(media_path, "rb") as f:
                files = {"image": (media_path.name, f, content_type)}
                response = requests.post(url, files=files, data=data, timeout=120)
            response.raise_for_status()
        except requests.exceptions.RequestException as e:
            raise requests.exceptions.RequestException(f"Error uploading media: {e}") from e

        result = response.json()
        name = result.get("name", media_path.name)
        sub = result.get("subfolder", "")
        return f"{sub}/{name}" if sub else name

    def node_has_input(self, class_type, name, timeout=10):
        """Whether a node class declares an input, from GET /object_info/<class_type>.

        Only a yes is cached: a no may be fixed by updating the node. Raises requests
        exceptions on transport failure.
        """
        key = (self.server, class_type, name)
        with _OBJECT_INFO_LOCK:
            if key in _NODE_INPUTS_SEEN:
                return True
        url = f"http://{self.server}/object_info/{quote(class_type, safe='')}"
        response = requests.get(url, timeout=timeout)
        response.raise_for_status()
        groups = ((response.json() or {}).get(class_type) or {}).get("input") or {}
        found = any(name in (group or {}) for group in groups.values())
        if found:
            with _OBJECT_INFO_LOCK:
                _NODE_INPUTS_SEEN.add(key)
        return found

    def get_input_choices(self, class_type, name, timeout=10):
        """The values a node class offers for a combo input, from GET /object_info/<class_type>.

        Not cached: LocalGGUFGenerate, for one, lists the models installed right now.
        Returns [] for an unknown class or an input that isn't a combo. Raises requests
        exceptions on transport failure.
        """
        url = f"http://{self.server}/object_info/{quote(class_type, safe='')}"
        response = requests.get(url, timeout=timeout)
        response.raise_for_status()
        groups = ((response.json() or {}).get(class_type) or {}).get("input") or {}
        for group in groups.values():
            spec = (group or {}).get(name)
            if not spec:
                continue
            # Older form: [[choices], {options}]. Newer: ["COMBO", {"options": [choices]}].
            choices = spec[0]
            if choices == "COMBO" and len(spec) > 1:
                choices = (spec[1] or {}).get("options")
            return [c for c in choices if isinstance(c, str)] if isinstance(choices, list) else []
        return []

    def get_node_output_types(self, class_type, timeout=10):
        """Declared output type names for a node class, e.g. ["IMAGE","MASK","AUDIO"].

        Fetched from GET /object_info/<class_type>. Used to work out which of a loader
        node's outputs carries which medium, so a single VHS "Load Video (Upload)" can
        have just its AUDIO (or just its IMAGE) links dropped when one of a reference
        video's track boxes is unticked. Reading the declared types beats hardcoding
        indices: VideoHelperSuite's output tuple has shifted across releases, but the
        type names are stable.

        Cached per (server, class_type) for the process lifetime; only non-empty
        results are cached, so a transient empty answer during a ComfyUI restart isn't
        poisoned in. Returns [] for an unknown class. Raises requests exceptions on
        transport failure — the caller decides whether to fall back.
        """
        key = (self.server, class_type)
        with _OBJECT_INFO_LOCK:
            cached = _OBJECT_INFO_CACHE.get(key)
        if cached is not None:
            return list(cached)

        url = f"http://{self.server}/object_info/{quote(class_type, safe='')}"
        response = requests.get(url, timeout=timeout)
        response.raise_for_status()
        info = response.json() or {}
        # Combo outputs arrive as a nested list of choices rather than a type name.
        outputs = [
            t if isinstance(t, str) else "COMBO"
            for t in ((info.get(class_type) or {}).get("output") or [])
        ]
        if outputs:
            with _OBJECT_INFO_LOCK:
                _OBJECT_INFO_CACHE[key] = list(outputs)
        return outputs

    def free_memory(self, unload_models=True, free_memory=True):
        """
        Ask ComfyUI to release GPU memory.

        Args:
            unload_models: Unload loaded models from GPU/CPU memory
            free_memory: Run garbage collection / free cached allocations

        Raises:
            requests.exceptions.RequestException: On connection error
            RuntimeError: On server error response
        """
        url = f"http://{self.server}/free"
        payload = {"unload_models": unload_models, "free_memory": free_memory}
        try:
            response = requests.post(url, json=payload, timeout=15)
            if response.status_code not in (200, 204):
                raise RuntimeError(f"Server returned {response.status_code}: {response.text}")
        except requests.exceptions.RequestException as e:
            raise requests.exceptions.RequestException(f"Error connecting to server: {e}") from e

    def interrupt(self, prompt_id=None):
        """
        Ask ComfyUI to stop the running prompt (and drop it from the queue if
        it hasn't started yet).

        Args:
            prompt_id: Optional prompt ID to also remove from the pending queue

        Raises:
            requests.exceptions.RequestException: On connection error
        """
        try:
            requests.post(f"http://{self.server}/interrupt", json={}, timeout=15)
            if prompt_id:
                requests.post(
                    f"http://{self.server}/queue",
                    json={"delete": [prompt_id]},
                    timeout=15,
                )
        except requests.exceptions.RequestException as e:
            raise requests.exceptions.RequestException(f"Error connecting to server: {e}") from e

    def download_images(self, images, output_path):
        """
        Download multiple images from server.

        Args:
            images: List of image dicts from get_output_images
            output_path: Directory path to save images

        Returns:
            list: List of successfully downloaded file paths
        """
        output_dir = Path(output_path)
        output_dir.mkdir(parents=True, exist_ok=True)

        downloaded_files = []
        for img in images:
            result = self.download_image(
                img["filename"],
                img["subfolder"],
                img["type"],
                output_dir
            )
            if result:
                downloaded_files.append(result)

        return downloaded_files
