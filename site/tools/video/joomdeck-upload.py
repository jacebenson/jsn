#!/usr/bin/env python3
"""Stream a finished MP4 to JoomDeck using only Python's standard library."""
import argparse
import hashlib
import json
import mimetypes
import os
from pathlib import Path
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, newurl):
        # Never forward an agent credential to a redirect destination.
        return None


class Multipart:
    def __init__(self, metadata, files, nested=True):
        self.boundary = "joomdeck-" + uuid.uuid4().hex
        self.parts = []
        for name, value in metadata.items():
            self.parts.append((f'--{self.boundary}\r\nContent-Disposition: form-data; name="recording[{name}]"\r\n\r\n{value}\r\n'.encode(), None))
        for name, path in files.items():
            field = f"recording[{name}]" if nested else name
            filename = re.sub(r"[^a-zA-Z0-9._-]", "_", path.name)
            content_type = "video/mp4" if name == "video" else "text/plain"
            header = f'--{self.boundary}\r\nContent-Disposition: form-data; name="{field}"; filename="{filename}"\r\nContent-Type: {content_type}\r\n\r\n'.encode()
            self.parts.append((header, path))
        self.final = f"--{self.boundary}--\r\n".encode()
        self.length = len(self.final) + sum(len(header) + (path.stat().st_size + 2 if path else 0) for header, path in self.parts)

    def __iter__(self):
        for header, path in self.parts:
            yield header
            if path:
                with path.open("rb") as source:
                    while chunk := source.read(1024 * 1024):
                        yield chunk
                yield b"\r\n"
        yield self.final


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def request_json(opener, request_factory, timeout):
    # Construct a fresh body on every retry; iterable multipart bodies are consumed.
    for attempt in range(3):
        try:
            with opener.open(request_factory(), timeout=timeout) as response:
                return json.load(response) if response.status != 204 else None
        except urllib.error.HTTPError as error:
            if error.code >= 500 and attempt < 2:
                time.sleep(2 ** attempt)
                continue
            try:
                message = json.loads(error.read()).get("error", "Upload rejected")
            except (ValueError, AttributeError):
                message = "Server rejected the request"
            raise RuntimeError(f"HTTP {error.code}: {message}") from None
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt == 2:
                raise RuntimeError("Connection failed; rerun with the same arguments/key to safely retry.") from None
            time.sleep(2 ** attempt)


def chunked_upload(opener, base, auth, key, metadata, files, digest, limits, timeout):
    video = files["video"]
    payload = json.dumps({"bytes": video.stat().st_size, "sha256": digest,
                          "filename": video.name, "recording": metadata}).encode()
    session = request_json(opener, lambda: urllib.request.Request(base + "/api/v1/uploads", data=payload,
        headers={**auth, "Idempotency-Key": key, "Content-Type": "application/json"}, method="POST"), timeout)
    identity = session["id"]
    if not re.fullmatch(r"[0-9a-f]{64}", identity):
        raise RuntimeError("Invalid upload session identity.")
    chunk_bytes = session["chunk_bytes"]
    if not isinstance(chunk_bytes, int) or not 1 <= chunk_bytes <= 16 * 1024 * 1024:
        raise RuntimeError("Invalid upload chunk size.")
    if session["source_sha256"] != digest or session["bytes"] != video.stat().st_size:
        raise RuntimeError("Upload session does not match the original video.")
    received = set(session["received"])
    with video.open("rb") as source:
        for index in range(session["total_chunks"]):
            if session.get("completed") or index in received:
                source.seek(chunk_bytes, 1)
                continue
            chunk = source.read(chunk_bytes)
            checksum = hashlib.sha256(chunk).hexdigest()
            request_json(opener, lambda: urllib.request.Request(
                f"{base}/api/v1/uploads/{identity}/chunks/{index}", data=chunk,
                headers={**auth, "Content-Type": "application/octet-stream", "X-Chunk-SHA256": checksum}, method="PUT"), timeout)
    def complete_request():
        body = Multipart({}, {name: path for name, path in files.items() if name != "video"}, nested=False)
        return urllib.request.Request(f"{base}/api/v1/uploads/{identity}/complete", data=body,
            headers={**auth, "Content-Type": "multipart/form-data; boundary=" + body.boundary,
                     "Content-Length": str(body.length)}, method="POST")
    return request_json(opener, complete_request, timeout)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("video", type=Path)
    parser.add_argument("--title")
    parser.add_argument("--description", default="")
    parser.add_argument("--collection", default="")
    parser.add_argument("--format", dest="editorial_format", default="")
    parser.add_argument("--revision", default="")
    parser.add_argument("--captions", type=Path)
    parser.add_argument("--retention-days", type=int, default=7)
    parser.add_argument("--idempotency-key")
    parser.add_argument("--base-url", default=os.environ.get("JOOMDECK_URL", "https://joomdeck.com"))
    parser.add_argument("--token-file", type=Path, default=Path(os.environ.get("JOOMDECK_AGENT_TOKEN_FILE", "~/.config/joomdeck/agent-token")).expanduser())
    parser.add_argument("--timeout", type=int, default=600)
    args = parser.parse_args()
    parsed = urllib.parse.urlsplit(args.base_url)
    if parsed.username or parsed.password or parsed.query or parsed.fragment or not parsed.hostname:
        parser.error("Use a base URL without credentials, query parameters or fragments.")
    if parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost", "::1")):
        parser.error("HTTPS is required except for a loopback test server.")
    token = os.environ.get("JOOMDECK_AGENT_TOKEN", "").strip()
    if not token and args.token_file.is_file():
        token = args.token_file.read_text().strip()
    if not re.fullmatch(r"jd_agent_[0-9a-f]{64}", token):
        parser.error("Set JOOMDECK_AGENT_TOKEN or provide a private --token-file.")
    files = {"video": args.video}
    if args.captions:
        files["captions"] = args.captions
    for path in files.values():
        if not path.is_file() or path.stat().st_size == 0:
            parser.error(f"Missing or empty file: {path}")
    metadata = {"title": args.title or args.video.name, "description": args.description,
                "collection_name": args.collection, "editorial_format": args.editorial_format,
                "revision_label": args.revision, "retention_days": str(args.retention_days)}
    digest = sha256(args.video)
    identity = {"metadata": metadata, "files": {name: sha256(path) for name, path in files.items()}}
    key = args.idempotency_key or hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    opener = urllib.request.build_opener(NoRedirect())
    base = args.base_url.rstrip("/")
    auth = {"Authorization": "Bearer " + token, "Accept": "application/json",
            "User-Agent": "joomdeck-upload/1.0"}
    with opener.open(urllib.request.Request(base + "/api/v1/capabilities", headers=auth), timeout=30) as response:
        limits = json.load(response)["limits"]
    if args.video.stat().st_size > limits["max_bytes"]:
        parser.error("Video exceeds this server's upload size limit.")
    if limits.get("resumable") and args.video.stat().st_size > 32 * 1024 * 1024:
        result = chunked_upload(opener, base, auth, key, metadata, files, digest, limits, args.timeout)
    else:
        def multipart_request():
            body = Multipart(metadata, files)
            return urllib.request.Request(base + "/api/v1/recordings", data=body,
                headers={**auth, "Idempotency-Key": key, "Content-Type": "multipart/form-data; boundary=" + body.boundary, "Content-Length": str(body.length)}, method="POST")
        result = request_json(opener, multipart_request, args.timeout)
    if result.get("source_sha256") != digest:
        raise RuntimeError("The server's source checksum does not match the file uploaded.")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, KeyError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
