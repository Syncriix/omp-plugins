"""Recognizes recordings on the GPU with OpenVINO Whisper or Qwen3-ASR. transcribe.py runs it as `python -I -B`.

It is a process of its own because the Python that reaches the GPU can be a Windows one, started from WSL. So it uses
only what both systems have. Audio, vocabulary and words pass through its pipes, never through arguments or files.
It takes one recording after another and keeps the model loaded in between, but nothing of what was said or hinted.

stdin: for each recording one line of JSON {"engine": "openvino-whisper" | "openvino-qwen3-asr", "model",
"language": "auto" | "en" | "de", "hotwords": string | null, "bytes"}, then that many bytes of mono 24 kHz 16-bit PCM.
The worker sends the next recording only after the reply to the last one. When it closes stdin, this process ends at
once, whatever it is doing.
stdout: the line "ready" once Python runs, then for each recording one line of JSON {"code", "text"?}. The codes are the
worker's: 0 with the text, 1 any other failure, 2 OpenVINO GenAI or the model does not load, 3 nothing recognized, 5 no
GPU. After any code but 0 this process ends.
"""

from __future__ import annotations

import faulthandler
import io
import json
import os
import queue
import sys
import threading
from array import array
from collections.abc import Iterator

LIMIT = 16 * 60
"""Seconds one recording may take until this process ends itself, whatever it does. The plugin stops a worker sooner."""
RATE = 16_000
FRAME = RATE // 50  # 20 ms
QUIET = 16  # frames, so 320 ms
LANGUAGES = ("en", "de")
# What Qwen3-ASR calls them. It names no language ("None") when it hears no speech.
CODES = {"english": "en", "german": "de", "none": ""}


class Stop(Exception):
    """Ends recognition with the code in args[0]."""


class Whisper:
    """
    One of the two engines, which hold all that depends on them: loading a model folder, decoding at most WINDOW
    samples of 16 kHz audio, and where windows() may cut longer audio.
    """

    # OpenVINO Whisper can return only the first 30 s window of longer input, so longer audio is split.
    WINDOW = 29 * RATE
    SEARCH_START = 18 * RATE
    SEARCH_END = 27 * RATE

    def __init__(self, model: str) -> None:
        import openvino_genai
        # The GPU by name: AUTO could run on the CPU. Without a GPU this raises.
        self.pipeline = openvino_genai.WhisperPipeline(model, "GPU")

    def decode(self, samples: array, language: str | None, hotwords: str | None) -> tuple[str, str]:
        """The words and the code of their language, "" if unknown. Without a language, the model detects one."""
        options = {"task": "transcribe"}
        if language:
            options["language"] = f"<|{language}|>"
        if hotwords:
            options["hotwords"] = hotwords
        result = self.pipeline.generate(samples, **options)
        return "".join(result.texts).strip(), detected(result)


class Qwen:
    """The other engine, Qwen3-ASR, with the same interface. Its words stay exactly as the model writes them."""

    # It hears best with the whole utterance as context, so only audio beyond this is split.
    WINDOW = 80 * RATE
    SEARCH_START = 50 * RATE
    SEARCH_END = 78 * RATE
    NAMES = {"en": "English", "de": "German"}

    def __init__(self, model: str) -> None:
        import openvino_genai
        self.pipeline = openvino_genai.ASRPipeline(model, "GPU")  # by name, as above

    def decode(self, samples: array, language: str | None, hotwords: str | None) -> tuple[str, str]:
        # Fast German can pass 512 tokens in 80 s, and text beyond the limit is lost without an error.
        options = {"max_new_tokens": 1024}
        if language:
            options["language"] = self.NAMES[language]
        if hotwords:
            options["context"] = hotwords
        result = self.pipeline.generate(samples, **options)
        return "".join(result.texts), detected(result)


ENGINES = {"openvino-whisper": Whisper, "openvino-qwen3-asr": Qwen}


def detected(result: object) -> str:
    """
    The code of the language a model heard, "" if unknown. Depending on the pipeline and version, OpenVINO GenAI
    reports one `language` or a list of `languages`, as a code, a token such as <|en|> or an English name.
    """
    name = getattr(result, "language", None) or next(iter(getattr(result, "languages", None) or ()), None) or ""
    name = name.strip("<|> ").lower()
    return CODES.get(name, name)


def main() -> None:
    # Native libraries print too, so the pipes get descriptors of their own. This also takes the pipe off standard
    # input, where the read in receive() could block a Windows library that asks for that handle while it loads.
    null = os.open(os.devnull, os.O_RDWR)
    source, sink = os.fdopen(os.dup(0), "rb"), os.fdopen(os.dup(1), "wb")
    for standard in (0, 1, 2):
        os.dup2(null, standard)
    # Works even while native code holds the interpreter lock, which receive() needs. Every job starts it anew.
    faulthandler.dump_traceback_later(LIMIT, exit=True, file=null)
    jobs = queue.Queue(1)
    threading.Thread(target=receive, args=(source, jobs), daemon=True).start()
    sink.write(b"ready\n")
    sink.flush()
    recognizer = loaded = None
    while True:
        request, pcm = jobs.get()
        faulthandler.dump_traceback_later(LIMIT, exit=True, file=null)
        try:
            wanted = request["engine"], request["model"]
            if wanted != loaded:
                recognizer = None  # Frees the last model first, so that only one is in memory.
                recognizer, loaded = load(*wanted), wanted
            reply = {"code": 0, "text": recognize(pcm, recognizer, request["language"], request["hotwords"])}
        except Stop as stop:
            reply = {"code": stop.args[0]}
        except Exception:
            reply = {"code": 1}
        sink.write(json.dumps(reply).encode() + b"\n")
        sink.flush()
        if reply["code"]:
            return
        del request, pcm, reply  # The wait for the next recording keeps nothing of this one.


def receive(source: io.BufferedReader, jobs: queue.Queue[tuple[dict, bytes]]) -> None:
    """
    Hands every complete job to main(). Ends this process once the worker is gone, also while native code runs: the
    read returns when stdin closes. A job sent before the reply to the last one can find the queue full, which ends it
    too, because waiting for room would miss the close.
    """
    try:
        while True:
            jobs.put_nowait(read_job(source))
    finally:
        os._exit(1)


def read_job(source: io.BufferedReader) -> tuple[dict, bytes]:
    """The next request and its audio. Raises if stdin closes before both are complete."""
    request = json.loads(source.readline())  # An empty line, as at the end, is not JSON.
    pcm = source.read(request["bytes"])
    if len(pcm) != request["bytes"]:
        raise EOFError
    return request, pcm


def recognize(pcm: bytes, recognizer: Whisper | Qwen, language: str, hotwords: str | None) -> str:
    """The text of every window of one recording in order, joined by spaces."""
    texts = []
    # Both engines detect many languages and have no option to narrow that. Only English and German are wanted, so a
    # window heard as any other is decoded again in the language of the window before it, at first German: that is what
    # Swiss German should become, which a model can take for a neighbouring language.
    spoken = "de"
    for part in windows(resample(pcm), recognizer):
        if language == "auto":
            text, heard = recognizer.decode(part, None, hotwords)
            if heard in LANGUAGES:
                spoken = heard
            elif heard:
                text, _ = recognizer.decode(part, spoken, hotwords)
        else:
            text, _ = recognizer.decode(part, language, hotwords)
        if text.strip():
            texts.append(text)
    if not texts:
        raise Stop(3)  # The same audio would give the same result.
    return " ".join(texts)


def load(engine: str, model: str) -> Whisper | Qwen:
    # Importing openvino also imports its model converter, which reports that to Google Analytics unless the user has
    # opted out. Without this module, the converter uses its own stub, which sends nothing.
    sys.modules["openvino_telemetry"] = None
    try:
        import openvino_genai  # noqa: F401
    except Exception:
        raise Stop(2) from None
    try:
        return ENGINES[engine](model)
    except Exception:
        raise Stop(2 if has_gpu() else 5) from None


def has_gpu() -> bool:
    """False only if OpenVINO works and lists no GPU."""
    try:
        import openvino
        return any(device.partition(".")[0] == "GPU" for device in openvino.Core().available_devices)
    except Exception:
        return True


def resample(pcm: bytes) -> array:
    """24 kHz 16-bit samples as 16 kHz float32 from -1 to 1. Every three samples become two, linearly interpolated."""
    source = array("h", pcm)
    if sys.byteorder == "big":
        source.byteswap()
    samples = array("f", bytes(4 * (len(source) // 3 + (len(source) + 2) // 3)))
    samples[0::2] = array("f", (value / 32768 for value in source[0::3]))
    samples[1::2] = array("f", ((a + b) / 65536 for a, b in zip(source[1::3], source[2::3])))
    return samples


def windows(samples: array, engine: Whisper | Qwen) -> Iterator[array]:
    """
    Parts of at most engine.WINDOW that together hold every sample once, in order. While more than that remains, the
    next part ends in the middle of the quietest 320 ms between SEARCH_START and SEARCH_END into the rest; the last
    part stays whole.
    """
    start = 0
    while len(samples) - start > engine.WINDOW:
        first = start + engine.SEARCH_START
        # The mean square of each 20 ms frame, then the sums of 16 consecutive frames.
        energy = [sum(value * value for value in samples[at:at + FRAME]) / FRAME
                  for at in range(first, start + engine.SEARCH_END, FRAME)]
        sums = [sum(energy[at:at + QUIET]) for at in range(len(energy) - QUIET + 1)]
        end = first + (sums.index(min(sums)) + QUIET // 2) * FRAME
        yield samples[start:end]
        start = end
    yield samples[start:]


if __name__ == "__main__":
    try:
        main()  # returns only after a failure
    finally:
        os._exit(1)  # Python would wait for native teardown.
