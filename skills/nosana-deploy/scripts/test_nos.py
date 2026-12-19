"""Checks of nos.py that need no network and no key: `python3 test_nos.py [path to another nos.py]`."""
import base64
import importlib.util
import io
import socket
import sys
import tarfile
import tempfile
import unittest
import unittest.mock
from pathlib import Path

DRIVER = Path(sys.argv.pop(1)) if len(sys.argv) > 1 and sys.argv[1].endswith(".py") else Path(__file__).with_name("nos.py")


def load_driver(name: str):
    spec = importlib.util.spec_from_file_location(name, DRIVER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeResponse:
    def __init__(self, body: bytes) -> None:
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *_exit_details) -> bool:
        return False

    def read(self, byte_count: int = -1) -> bytes:
        return self.body if byte_count < 0 else self.body[:byte_count]


class DriverChanges(unittest.TestCase):
    def setUp(self) -> None:
        self.addCleanup(setattr, socket, "getaddrinfo", socket.getaddrinfo)
        self.nos = load_driver("nos_changes_a")

    def test_the_lookup_is_wrapped_once_across_two_loads(self) -> None:
        wrapped_by_first_load = socket.getaddrinfo
        load_driver("nos_changes_b")
        self.assertIs(socket.getaddrinfo, wrapped_by_first_load, "a second load wrapped the lookup again")

    def test_one_tls_context_per_process(self) -> None:
        self.assertIs(self.nos.tls_context(), self.nos.tls_context())

    def test_a_pack_at_level_1_holds_the_same_files(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "job.txt"
            source.write_bytes(b"the same line again and again\n" * 4000)
            packs = {level: self.nos.pack_sources_as_base64([str(source)], compress_level=level).payload for level in (9, 1)}
            default_pack = self.nos.pack_sources_as_base64([str(source)]).payload
        contents = {}
        for level, pack in packs.items():
            with tarfile.open(fileobj=io.BytesIO(base64.b64decode(pack)), mode="r:gz") as archive:
                contents[level] = archive.extractfile("job.txt").read()
        self.assertEqual(contents[1], contents[9])
        self.assertGreaterEqual(len(packs[1]), len(packs[9]))
        self.assertEqual(len(default_pack), len(packs[9]), "the default is still level 9")

    def test_a_result_past_the_cap_is_refused_whole(self) -> None:
        self.nos.MAX_IPFS_DOCUMENT_BYTES = 16
        with unittest.mock.patch.object(self.nos.urllib.request, "urlopen", return_value=FakeResponse(b'{"logs": "' + b"x" * 40 + b'"}')):
            refused = self.nos.fetch_ipfs_document("Qm")
        self.assertFalse(refused.ok)
        self.assertIn("larger than 16 bytes", refused.error)
        with unittest.mock.patch.object(self.nos.urllib.request, "urlopen", return_value=FakeResponse(b'{"a": 1}')):
            read = self.nos.fetch_ipfs_document("Qm")
        self.assertEqual((read.ok, read.payload), (True, {"a": 1}))

    def test_result_polls_slow_down_after_five_minutes_and_never_pass_the_deadline(self) -> None:
        clock = [1000.0]
        sleeps: list[float] = []

        def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)
            clock[0] += seconds

        self.nos.request_api = lambda method, path, body=None: self.nos.ApiResult(True, {})
        with unittest.mock.patch.object(self.nos.time, "time", lambda: clock[0]), \
                unittest.mock.patch.object(self.nos.time, "sleep", fake_sleep):
            result = self.nos.wait_for_job_result("JOB", deadline=1000.0 + 3600 + 7)
        self.assertFalse(result.ok)
        self.assertEqual(sleeps[:30], [10] * 30, "the first five minutes poll every 10 s")
        self.assertEqual(set(sleeps[30:-1]), {30}, "then every 30 s")
        self.assertAlmostEqual(sum(sleeps), 3607, places=3, msg="the last wait ends at the deadline, not after it")
        self.assertEqual(len(sleeps), 30 + 110 + 1, "141 polls for a 60-minute rental, 361 before")


if __name__ == "__main__":
    unittest.main()
