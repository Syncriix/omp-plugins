"""Transcribes Native Voice recordings into private sidecar files. The plugin runs it as `python -I -B`.

The request is one JSON object on stdin:
{"sha256", "sourcePath", "directory", "model", "language": "auto" | "en" | "de", "vocab"?, "gpuPython"?}
The directory is omp-native-voice/transcripts, or omp-native-voice/profiles/<name>/transcripts for a named OMP profile.
The worker writes <directory>/<sha256>.json atomically and prints nothing. Exit codes: 0 the transcript is
written or already valid, 1 any other failure, 2 invalid setup or missing dependencies, 3 invalid or missing
input or nothing to transcribe, such as digital silence, 4 another worker holds the lock, 5 OpenVINO finds no GPU.
With --batch, stdin holds one such request per line, all with the same directory, model and gpuPython. The worker prints
the line "0" once a transcript is written or already valid, and only then does the plugin send the next request or
close stdin, which ends the worker with 0. Any failure ends it at once with its exit code and prints nothing.
The worker needs only the standard library. After every other check it starts recognize.py, which needs OpenVINO GenAI
and a GPU, with its own Python or, under WSL, with the Windows Python that gpuPython names. A batch keeps that process
and its model until the worker ends. The model folder's own config.json decides between Whisper and Qwen3-ASR, and the
sidecar names that engine. Neither stands in for the other.
"""

from __future__ import annotations

import contextlib
import fcntl
import hashlib
import json
import os
import re
import secrets
import signal
import stat
import struct
import subprocess
import sys
from datetime import datetime, timezone

RATE = 24_000
"""Native Voice records mono 16-bit PCM at this rate, for at most 300 seconds."""
MAX_DATA = 300 * RATE * 2
MAX_WAV = MAX_DATA + 4096  # the header and small metadata chunks
MAX_REQUEST = 64 * 1024
MAX_VOCAB = 8 * 1024
MAX_RESULT = 1024 * 1024
MAX_REPLY = 8 * MAX_RESULT  # JSON can escape one byte of text as six
MAX_CONFIG = 1024 * 1024
LIMIT = 16 * 60
"""Seconds one recording may take without the plugin, which stops a worker before that."""
SILENCE = 60
"""Seconds a batch waits for the plugin, which sends the next request or closes stdin at once."""
LANGUAGES = {"auto", "en", "de"}
WHISPER, QWEN = "openvino-whisper", "openvino-qwen3-asr"
REQUEST = {"sha256", "sourcePath", "directory", "model", "language"}
FIELDS = {"version", "sha256", "kind", "engine", "model", "language", "createdAt", "text"}
SHA256 = re.compile(r"[0-9a-f]{64}")
PROFILE = re.compile(r"[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9_-])?")
SESSION = re.compile(r"[A-Za-z0-9_-]{1,128}")
CLIP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z-([0-9a-f]{16})\.wav")
CREATED = re.compile(r"[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]"
                     r"(\.[0-9]{1,6})?(Z|\+00:00)")
MODEL = re.compile(r"[^/\\\x00-\x1f\x7f]+")
SURROGATE = re.compile("[\ud800-\udfff]")
# What JavaScript's String.prototype.trim removes. The plugin's reader shows no text that is only these.
SPACE = ("\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f"
         "\u205f\u3000\ufeff")
# The name write_result gives a file it is writing.
PARTIAL = re.compile(r"\.[0-9a-f]{64}\.[0-9a-f]{16}\.partial")
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
# Nonblocking, so that a FIFO in place of a file cannot stall the worker.
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC


class Exit(Exception):
    """Ends the worker with the exit code in args[0]."""


def main() -> int:
    batch = sys.argv[1:] == ["--batch"]
    replies = os.dup(1) if batch else None  # No other process inherits this descriptor.
    # Only the exit code and those replies reach the caller. Native libraries log too, and errors can quote paths or
    # speech.
    silent = os.open(os.devnull, os.O_WRONLY)
    os.dup2(silent, 1)
    os.dup2(silent, 2)
    with contextlib.suppress(OSError):
        os.nice(10)
    # A stopped worker takes recognize.py with it. A killed one cannot, but then stdin closes and that ends it.
    for number in (signal.SIGTERM, signal.SIGALRM):
        signal.signal(number, stop)
    burst = Burst()
    try:
        if not batch:
            transcribe(parse_request(sys.stdin.buffer.read(MAX_REQUEST + 1)), burst)
            return 0
        while True:
            # A plugin that hangs or is suspended must not keep the lock and the GPU.
            signal.alarm(SILENCE)
            line = sys.stdin.buffer.readline(MAX_REQUEST + 1)
            if not line:
                return 0
            transcribe(parse_request(line), burst)
            os.write(replies, b"0\n")
    except Exit as end:
        return end.args[0]
    except Exception:
        return 1
    finally:
        burst.close()


def transcribe(request: dict, burst: Burst) -> None:
    """Returns once the transcript is written or already valid, and raises otherwise."""
    signal.alarm(LIMIT)
    sha, directory, model, language = (request[key] for key in ("sha256", "directory", "model", "language"))
    folder = os.path.basename(model)
    root = os.path.dirname(directory)
    data = data_directory(root)
    # The sidecar names the model folder in UTF-8, which cannot hold the lone surrogates of an undecodable name.
    if not (canonical(directory) and os.path.basename(directory) == "transcripts" and data and canonical(model)
            and model_name(folder) and not SURROGATE.search(folder) and os.path.isdir(model)
            and language in LANGUAGES):
        raise Exit(2)
    windows = request.get("gpuPython")
    if windows is not None and not (canonical(windows) and windows.lower().endswith(".exe")
                                    and os.path.isfile(windows)):
        raise Exit(2)
    # The locks and the loaded model belong to one setup. Another one is a failure that passes with a new worker.
    setup = directory, model, windows
    if burst.setup and burst.setup != setup:
        raise Exit(1)
    burst.setup = setup
    hotwords = read_vocabulary(request["vocab"]) if "vocab" in request else None
    pcm = read_recording(data, root, request["sourcePath"], sha)
    if pcm.count(0) == len(pcm):
        raise Exit(3)  # Digital silence, in which a model can only make up words.
    if not burst.storage:
        burst.storage = open_storage(data, root)
    storage, *locks = burst.storage
    if valid_result(storage, sha):
        return
    # One worker at a time, across OMP processes and profiles, so that only one model is in memory. The worker holds the
    # locks until recognize.py has ended. For later recordings of a batch, which has them already, this changes nothing.
    try:
        for lock in locks:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise Exit(4) from None
    # The worker that held the lock may have written this transcript.
    if valid_result(storage, sha):
        return
    # All writes happen under the lock, so files named as this worker names them are left by one that died while
    # writing. Any other file stays.
    for name in os.listdir(storage):
        if PARTIAL.fullmatch(name):
            with contextlib.suppress(OSError):
                os.unlink(name, dir_fd=storage)
    text = burst.recognize(pcm, model, language, hotwords, windows)
    result = {
        "version": 1,
        "sha256": sha,
        "kind": "machine",
        "engine": burst.engine,
        "model": folder,
        "language": language,
        "createdAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "text": text,
    }
    try:
        data = (json.dumps(result, ensure_ascii=False, indent="\t") + "\n").encode()
    except UnicodeEncodeError:  # a lone surrogate in the text
        data = b""
    if not readable(data, sha):
        # Text the plugin would not show, such as only space to JavaScript. The same audio would give it again.
        raise Exit(3)
    write_result(storage, sha, data)


def parse_request(data: bytes) -> dict:
    try:
        request = json.loads(data) if len(data) <= MAX_REQUEST else None
    except (ValueError, RecursionError):
        request = None
    if not (isinstance(request, dict) and REQUEST <= request.keys() <= REQUEST | {"vocab", "gpuPython"}
            and all(isinstance(value, str) for value in request.values()) and SHA256.fullmatch(request["sha256"])):
        raise Exit(3)
    return request


def canonical(path: str) -> bool:
    """An absolute path in normal form: no ".", "..", empty parts, trailing slash or NUL."""
    return os.path.isabs(path) and os.path.normpath(path) == path and "\0" not in path


def data_directory(root: str) -> str | None:
    """The folder omp-native-voice that is the archive `root` or holds it for a named OMP profile."""
    profiles, name = os.path.split(root)
    data, folder = os.path.split(profiles)
    if folder == "profiles" and os.path.basename(data) == "omp-native-voice" and PROFILE.fullmatch(name):
        return data
    return root if name == "omp-native-voice" else None


def read_vocabulary(path: str) -> str | None:
    """Hints for either engine from a small UTF-8 file of comma-separated terms."""
    if not canonical(path):
        raise Exit(2)
    try:
        with open(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC), "rb") as file:
            if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
                raise Exit(2)
            data = file.read(MAX_VOCAB + 1)
        if len(data) > MAX_VOCAB:
            raise Exit(2)
        terms = (term.strip() for term in re.split(r"[,\n]", data.decode("utf-8-sig")))
    except (OSError, ValueError):
        raise Exit(2) from None
    return ", ".join(term for term in terms if term) or None


def engine_of(model: str) -> str:
    """Qwen3-ASR for a folder whose config.json has exactly that model type, as in OpenVINO GenAI, else Whisper."""
    try:
        with open(os.path.join(model, "config.json"), "rb") as file:
            config = json.loads(file.read(MAX_CONFIG))
    except (OSError, ValueError, RecursionError):
        config = None
    return QWEN if isinstance(config, dict) and config.get("model_type") == "qwen3_asr" else WHISPER


def read_recording(data: str, root: str, path: str, sha: str) -> bytes:
    """The samples of a recording in the archive root whose bytes hash to sha. Follows no links at or below data."""
    session, name = os.path.split(path)
    clip = CLIP.fullmatch(name)
    if not (canonical(path) and clip and clip[1] == sha[:16] and SESSION.fullmatch(os.path.basename(session))
            and os.path.dirname(session) == os.path.join(root, "recordings")):
        raise Exit(3)
    try:
        file = open(open_below(data, path, flags=FILE), "rb")
    except OSError:
        raise Exit(3) from None
    with file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            raise Exit(3)
        wav = file.read(MAX_WAV + 1)
    if len(wav) > MAX_WAV or hashlib.sha256(wav).hexdigest() != sha:
        raise Exit(3)
    return pcm_samples(wav)


def open_below(data: str, path: str, flags: int) -> int:
    """Opens path, which is data or inside it, without following a link at data or below."""
    *names, last = os.path.relpath(path, data).split("/")
    directory = os.open(data, DIRECTORY)
    try:
        for name in names:
            parent, directory = directory, os.open(name, DIRECTORY, dir_fd=directory)
            os.close(parent)
        return os.open(last, flags, dir_fd=directory)
    finally:
        os.close(directory)


def pcm_samples(wav: bytes) -> bytes:
    """The data of a complete mono 24 kHz 16-bit PCM WAV with 2 bytes to 300 seconds of audio."""
    if len(wav) < 12 or wav[:4] != b"RIFF" or wav[8:12] != b"WAVE":
        raise Exit(3)
    end = 8 + struct.unpack_from("<I", wav, 4)[0]
    if end > len(wav):
        raise Exit(3)  # cut off
    offset, layout = 12, None
    while offset + 8 <= end:
        kind, size = struct.unpack_from("<4sI", wav, offset)
        offset += 8
        if offset + size > end:
            raise Exit(3)
        if kind == b"fmt " and size >= 16:
            layout = struct.unpack_from("<HHIIHH", wav, offset)
        elif kind == b"data":
            if layout != (1, 1, RATE, RATE * 2, 2, 16) or not 0 < size <= MAX_DATA or size % 2:
                raise Exit(3)
            return wav[offset:offset + size]
        offset += size + size % 2  # chunks are padded to an even length
    raise Exit(3)


def open_storage(data: str, root: str) -> tuple[int, int, int]:
    """
    The private transcript directory of the archive root and its lock file, created if missing, and the data directory,
    which serves as the lock of all profiles. Follows no links.
    """
    try:
        parent = open_below(data, root, flags=DIRECTORY)
        try:
            with contextlib.suppress(FileExistsError):
                os.mkdir("transcripts", 0o700, dir_fd=parent)
            directory = os.open("transcripts", DIRECTORY, dir_fd=parent)
        finally:
            os.close(parent)
        # The plugin reads only its user's own transcripts.
        if os.fstat(directory).st_uid != os.getuid():
            raise Exit(2)
        os.fchmod(directory, 0o700)  # mkdir does not change a directory that exists
        lock = os.open(".lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory)
        shared = os.open(data, DIRECTORY)
    except OSError:
        raise Exit(2) from None
    return directory, lock, shared


def valid_result(directory: int, sha: str) -> bool:
    """
    Whether the plugin would show the transcript of sha, by its reader's checks, so that a worker replaces every
    transcript the plugin ignores. The reader trusts only this user's own regular file under one name, closed to
    every other user and at most 1 MiB in size.
    """
    try:
        with open(os.open(f"{sha}.json", FILE, dir_fd=directory), "rb") as file:
            info = os.fstat(file.fileno())
            if not (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid()
                    and not info.st_mode & 0o077 and info.st_size <= MAX_RESULT):
                return False
            data = file.read(MAX_RESULT + 1)
    except OSError:
        return False
    return len(data) == info.st_size and readable(data, sha)


def readable(data: bytes, sha: str) -> bool:
    """Whether the plugin's reader accepts data as the transcript of sha: exactly its fields, checked as it does."""
    try:
        # Strict UTF-8. Like the reader's TextDecoder, this skips one byte order mark.
        result = json.loads(data.decode("utf-8-sig")) if len(data) <= MAX_RESULT else None
    except (ValueError, RecursionError):
        return False
    if not (isinstance(result, dict) and result.keys() == FIELDS
            and all(isinstance(result[key], str) for key in FIELDS - {"version"})):
        return False
    version = result["version"]  # JSON has one kind of number: 1.0 is 1 too
    return (type(version) in (int, float) and version == 1 and result["sha256"] == sha
            and result["kind"] == "machine" and result["engine"] in (WHISPER, QWEN)
            and model_name(result["model"]) and result["language"] in LANGUAGES
            and bool(CREATED.fullmatch(result["createdAt"])) and bool(result["text"].strip(SPACE)))


def model_name(name: str) -> bool:
    """
    A model folder name the plugin shows: 1 to 255 UTF-16 code units, as JavaScript counts them, not "." or "..",
    and no slash, backslash or ASCII control character.
    """
    return (bool(MODEL.fullmatch(name)) and name not in (".", "..")
            and len(name.encode("utf-16-le", "surrogatepass")) <= 2 * 255)


class Burst:
    """
    What the recordings of one worker share: the transcript directory with the locks, and recognize.py with its model.
    Each opens for the first recording that needs it and stays until the worker ends.
    """

    def __init__(self) -> None:
        self.setup = self.storage = self.process = self.engine = self.model = None

    def recognize(self, pcm: bytes, model: str, language: str, hotwords: str | None, windows: str | None) -> str:
        """The words recognize.py hears. Any failure ends the worker, so no reply can pass for a later one."""
        if not self.process:
            self.start(model, windows)
        request = {"engine": self.engine, "model": self.model, "language": language, "hotwords": hotwords,
                   "bytes": len(pcm)}
        self.process.stdin.write(json.dumps(request).encode() + b"\n" + pcm)
        self.process.stdin.flush()  # and stays open: closing it ends recognize.py
        reply = json.loads(self.process.stdout.readline(MAX_REPLY))
        if reply["code"]:
            raise Exit(reply["code"])
        return reply["text"]

    def start(self, model: str, windows: str | None) -> None:
        """Starts recognize.py in this Python, or in the Windows one at the WSL path `windows`."""
        # Links end here: Windows cannot follow one that points to a Linux path.
        script = os.path.join(os.path.dirname(os.path.realpath(__file__)), "recognize.py")
        python, folder = sys.executable, None
        self.engine, self.model = engine_of(model), model
        if windows:
            # Its own folder is a working directory that Windows has, too.
            python, folder = windows, os.path.dirname(windows)
            script, self.model = windows_path(script), windows_path(os.path.realpath(model))
        try:
            self.process = subprocess.Popen([python, "-I", "-B", script], stdin=subprocess.PIPE,
                                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=folder)
        except OSError:
            raise Exit(2) from None
        if self.process.stdout.readline(16) != b"ready\n":
            raise Exit(2)  # This Python did not start, or it cannot read the script.

    def close(self) -> None:
        """Ends recognize.py. The lock goes after it, with this process."""
        if self.process:
            for number in (signal.SIGTERM, signal.SIGALRM):
                signal.signal(number, signal.SIG_IGN)  # The plugin can stop a worker that is already ending.
            # Under WSL this ends the Windows process as well.
            self.process.kill()
            self.process.wait()


def stop(*_: object) -> None:
    raise Exit(1)


def windows_path(path: str) -> str:
    """The name Windows has for a WSL path."""
    try:
        result = subprocess.run(["wslpath", "-w", path], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=30, check=True)
    except (OSError, subprocess.SubprocessError):
        raise Exit(2) from None
    return os.fsdecode(result.stdout.removesuffix(b"\n"))


def write_result(directory: int, sha: str, data: bytes) -> None:
    """Publishes the transcript under its final name only when it is complete and on disk."""
    partial = f".{sha}.{secrets.token_hex(8)}.partial"
    file = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600,
                   dir_fd=directory)
    try:
        with open(file, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.rename(partial, f"{sha}.json", src_dir_fd=directory, dst_dir_fd=directory)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(partial, dir_fd=directory)
        raise
    os.fsync(directory)


if __name__ == "__main__":
    sys.exit(main())
