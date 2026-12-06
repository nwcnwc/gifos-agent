"""examples/tv_channel.py joins again when the site's version.json names a new release.
A local version.json that refuses urllib's default User-Agent (as the site's CDN does: 403) and a stand-in
gifos_agent (no browser, no meeting). Run: python3 -m unittest discover -s python/tests
TV_CHANNEL=<path> runs it on another copy of the example (a before/after check)."""
import http.server
import json
import os
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
EXAMPLE = os.environ.get("TV_CHANNEL") or os.path.join(HERE, "..", "examples", "tv_channel.py")

# The stand-in seat: join() hosts at once, a film plays until the seat leaves, state() says it hosts.
FAKE_AGENT = textwrap.dedent('''
    import asyncio
    class MeetingError(Exception):
        pass
    class _Meet:
        def __init__(self, link):
            self.link, self.closed, self._films = link, False, []
        async def stage_play(self, path, start_at=0, clear=False):
            f = {"len": 600.0, "ended": asyncio.get_running_loop().create_future()}
            self._films.append(f)
            return f
        async def state(self):
            return {"joined": not self.closed, "me": {"admin": True}}
        async def leave(self):
            self.closed = True
            for f in self._films:
                if not f["ended"].done():
                    f["ended"].set_result({"pos": 1, "len": 600, "why": "left", "early": False})
    async def join(link, **kw):
        return _Meet(link + "&v=abc")
''')


class _Site(http.server.BaseHTTPRequestHandler):
    latest = "1.0.0"

    def do_GET(self):
        if (self.headers.get("User-Agent") or "").startswith("Python-urllib"):
            self.send_response(403)
            self.end_headers()
            return
        body = json.dumps({"latest": _Site.latest}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


class TvChannelRelease(unittest.TestCase):
    def test_joins_again_on_a_new_release(self):
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Site)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        tmp = tempfile.TemporaryDirectory()
        try:
            pkg = os.path.join(tmp.name, "gifos_agent")
            os.makedirs(pkg)
            with open(os.path.join(pkg, "__init__.py"), "w") as f:
                f.write(FAKE_AGENT)
            with open(os.path.join(tmp.name, "film.webm"), "w") as f:
                f.write("x")
            with open(os.path.join(tmp.name, "playlist.json"), "w") as f:
                json.dump([{"file": "film.webm", "title": "Film"}], f)
            env = dict(os.environ, PYTHONPATH=tmp.name, GIFOS_HOST_PASSWORD="pw")
            p = subprocess.Popen([sys.executable, "-u", EXAMPLE, "tv-test", os.path.join(tmp.name, "playlist.json"),
                                  "--site", "http://127.0.0.1:%d" % srv.server_address[1],
                                  "--state", os.path.join(tmp.name, "state"), "--check-every", "1"],
                                 env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            lines = []
            threading.Thread(target=lambda: [lines.append(x) for x in p.stdout], daemon=True).start()
            try:
                t0 = time.time()
                while time.time() - t0 < 10 and not any('"play"' in x for x in lines):
                    time.sleep(0.1)
                _Site.latest = "1.0.1"          # the site ships a release
                while time.time() - t0 < 30 and sum('"joined"' in x for x in lines) < 2:
                    time.sleep(0.1)
            finally:
                p.kill()
                p.wait()
            out = "".join(lines)
            self.assertIn('"site.update"', out, out[-2000:])
            self.assertIn('"to": "1.0.1"', out)
            self.assertEqual(out.count('"joined"'), 2, out[-2000:])
        finally:
            srv.shutdown()
            tmp.cleanup()


if __name__ == "__main__":
    unittest.main()
