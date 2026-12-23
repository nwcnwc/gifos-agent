"""A meeting seat held by a gifos-agent-stdio child process (see the Node package's src/stdio.js)."""
import asyncio
import base64
import inspect
import io
import json
import os
import shutil
import struct
import wave

__all__ = ["Meeting", "MeetingError", "join", "bridge_command", "to_wav"]


class MeetingError(Exception):
    """The meeting's own sentence for a call it refused, ready to show a person."""


def bridge_command():
    """The command that starts the seat: GIFOS_AGENT_BRIDGE (a path to src/stdio.js, run with node), else the
    gifos-agent-stdio program on PATH (npm install -g @gifos-app/agent), else npx."""
    path = os.environ.get("GIFOS_AGENT_BRIDGE")
    if path:
        return [os.environ.get("GIFOS_NODE", "node"), path]
    exe = shutil.which("gifos-agent-stdio")
    if exe:
        return [exe]
    return ["npx", "--yes", "-p", "@gifos-app/agent", "gifos-agent-stdio"]


def to_wav(pcm, rate=24000):
    """Mono 16-bit PCM (bytes, little-endian, or a sequence of ints) as a WAV file's bytes: what say() plays."""
    if not isinstance(pcm, (bytes, bytearray, memoryview)):
        pcm = struct.pack("<%dh" % len(pcm), *[max(-32768, min(32767, int(x))) for x in pcm])
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(rate))
        w.writeframes(bytes(pcm))
    return buf.getvalue()


def _line_matches(line, to_me=False, trusted=False, from_admin=False, kinds=None):
    """What a lines() filter keeps: the Node package's lineMatches, rule for rule. Captions are self-reported, so
    trusted keeps only the speaker's own engine or a line this page trusts."""
    if not isinstance(line, dict) or line.get("final") is False:
        return False
    kind = line.get("kind")
    if kinds and kind not in kinds:
        return False
    if not kinds and kind in ("spoken", "system"):
        return False  # never its own words back
    if line.get("mine"):
        return False
    if to_me and not line.get("toMe"):
        return False
    if from_admin and not line.get("fromAdmin"):
        return False
    if trusted and kind != "chat" and line.get("trust") not in ("own", "trusted"):
        return False
    return True


class _AudioIn:
    """The room's sound as this seat hears it: an async iterator of {"pcm": bytes (16-bit mono), "rate", "ts"}, 20 ms a
    frame. Ends when closed or when the meeting does. A core seat that moves to a new core (an update) opens it again there
    by itself: the iterator goes on with the new port's frames."""

    def __init__(self, meet, port, info, args=None):
        self._m = meet
        self.id = port
        self.info = info
        self._args = args or {}
        self._q = asyncio.Queue()

    def _push(self, item):
        self._q.put_nowait(item)

    def __aiter__(self):
        return self

    async def __anext__(self):
        item = await self._q.get()
        if item is None:
            raise StopAsyncIteration
        return item

    async def close(self):
        if self._m._ports.pop(self.id, None) is None:
            return
        self._q.put_nowait(None)
        if not self._m.closed:
            try:
                await self._m.call("audio.in.close", {"port": self.id})
            except MeetingError:
                pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        await self.close()


class _App:
    def __init__(self, meet):
        self._m = meet

    async def run(self, app_id):
        return await self._m.call("app.run", {"id": app_id})

    async def stop(self):
        return await self._m.call("app.stop")

    async def room(self, op, args=None):
        """The shared app's people and gifos.room session: room("state"), room("join"), room("move", {...})."""
        return (await self._m.call("app.room", {"op": op, "args": args or {}})).get("result")

    async def data(self, op, collection, key=None, value=None):
        """The shared app's data, as the app reads and writes it: get, getAll, put, delete."""
        return (await self._m.call("app.data", {"op": op, "collection": collection, "key": key, "value": value})).get("result")


class Meeting:
    """One agent seat. Every method is one call of the meeting page's gifosAgent contract."""

    def __init__(self, proc, tts=None, cmd=()):
        self._proc = proc
        self._cmd = list(cmd)
        self.joined = False
        self._tts = tts
        self._next = 0
        self._waiting = {}
        self._handlers = {}
        self._queues = []
        self._ports = {}
        self._unclaimed = {}  # frames of a port whose open answer is still on its way to audio_in()
        self.closed = False
        self.core = False
        self.link = None
        self._played = []  # futures waiting for the film now on the Stage to stop
        # says in flight: id -> future. Each ends on its say.done, or when the seat it played on goes away ("rejoining":
        # a new core never finishes the old one's clip; _finish: the seat closed), so `await say()` never hangs.
        self._saying = {}
        self._say_early = {}  # a say.done that came before the say call's answer (only while a call is out)
        self._say_calls = 0
        self.app = _App(self)
        self._reader = asyncio.ensure_future(self._read())

    async def _read(self):
        try:
            while True:
                raw = await self._proc.stdout.readline()
                if not raw:
                    break
                try:
                    m = json.loads(raw)
                except ValueError:
                    continue
                if "event" in m:
                    self._event(m["event"] or {})
                    continue
                fut = self._waiting.pop(m.get("id"), None)
                if fut and not fut.done():
                    fut.set_result(m)
        finally:
            self._finish(self._seat_gone())

    def _event(self, ev):
        t, d = ev.get("type"), ev.get("data")
        port = self._ports.get(d.get("port")) if isinstance(d, dict) else None
        if t == "audio.in.frame" and isinstance(d, dict):
            f = {"pcm": base64.b64decode(d.get("pcm") or ""), "rate": d.get("rate"), "ts": d.get("ts")}
            if port:
                port._push(f)
            else:  # the first frames can come in right behind the open's answer, before audio_in() files the port
                self._unclaimed.setdefault(d.get("port"), []).append(f)
                del self._unclaimed[d.get("port")][:-250]
            return
        if port and t == "port.closed":
            if isinstance(d, dict) and d.get("why") == "left":
                return  # the seat left with it: on its way to a new core ("rejoined" opens it again) or out ("left" ends all)
            self._ports.pop(port.id, None)
            port._push(None)
            return
        if t == "rejoining":
            self._settle_says("rejoin")
        if t == "say.done" and isinstance(d, dict) and d.get("id"):
            fut = self._saying.pop(d["id"], None)
            if fut and not fut.done():
                fut.set_result(d)
            elif self._say_calls:
                self._say_early[d["id"]] = d
        if t == "rejoined":  # core mode: the seat is back, seated, in a new core (an update): its ports open again there
            for p in list(self._ports.values()):
                asyncio.ensure_future(self._reopen(p))
        calls =[(fn, d) for fn in self._handlers.get(t, ())] + [(fn, ev) for fn in self._handlers.get("*", ())]
        for fn, arg in calls:
            try:
                fn(arg)
            except Exception:  # a handler's fault is its own
                pass
        if t == "line":
            for q, flt in list(self._queues):
                if _line_matches(d, **flt):
                    q.put_nowait(d)
        if t == "played":
            waiting, self._played = self._played, []
            for fut in waiting:
                if not fut.done():
                    fut.set_result(d)
        if t == "left":
            self._finish()

    async def _reopen(self, port):
        old, error = port.id, ""
        for i in range(3):
            if self.closed or self._ports.get(old) is not port:
                return
            try:
                r = await self.call("audio.in.open", port._args)
            except MeetingError as e:
                error = str(e)
                await asyncio.sleep(1 + i)
                continue
            if self._ports.pop(old, None) is not port:  # closed while it reopened
                try:
                    await self.call("audio.in.close", {"port": r.get("port")})
                except MeetingError:
                    pass
                return
            port.id, port.info = r.get("port"), r
            self._ports[port.id] = port
            for f in self._unclaimed.pop(port.id, []):
                port._push(f)
            return
        if self._ports.pop(old, None) is port:
            port._push(None)
            for fn in list(self._handlers.get("port.lost", ())):
                try:
                    fn({"kind": "audio.in", "error": error})
                except Exception:
                    pass

    def _seat_gone(self):
        if self.joined:
            return "The meeting seat closed."
        return ("The GifOS agent seat (" + " ".join(self._cmd) + ") stopped before joining. It needs Node 22 or later and "
                "the @gifos-app/agent package (npm install -g @gifos-app/agent, or GIFOS_AGENT_BRIDGE set to its src/stdio.js); "
                "its own error is printed above.")

    def _finish(self, why="The meeting seat closed."):
        if self.closed:
            return
        self.closed = True
        for q, _ in self._queues:
            q.put_nowait(None)
        for p in list(self._ports.values()):
            p._push(None)
        self._ports.clear()
        for fut in self._waiting.values():
            if not fut.done():
                fut.set_exception(MeetingError(why))
        self._waiting.clear()
        for fut in self._played:
            if not fut.done():
                fut.set_result({"why": "closed"})
        self._played = []
        self._settle_says("closed")

    def _settle_says(self, why):
        waiting, self._saying = self._saying, {}
        for fut in waiting.values():
            if not fut.done():
                fut.set_result({"stopped": why})

    async def _send(self, msg):
        if self.closed:
            raise MeetingError("This meeting is closed.")
        self._next += 1
        msg["id"] = self._next
        fut = asyncio.get_running_loop().create_future()
        self._waiting[self._next] = fut
        try:
            self._proc.stdin.write((json.dumps(msg) + "\n").encode())
            await self._proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError):
            self._waiting.pop(self._next, None)
            raise MeetingError(self._seat_gone()) from None
        r = await fut
        if not r.get("ok"):
            raise MeetingError(r.get("error") or "The meeting page did not answer.")
        return r

    async def call(self, name, args=None):
        """Any call of the contract by name, e.g. call("hand", {"up": True}). Returns the page's answer."""
        return (await self._send({"call": name, "args": args or {}})).get("answer") or {}

    def on(self, event_type, fn):
        """fn(data) for every event of that type ("*": fn({type, data}) for all). Returns a function that removes it."""
        self._handlers.setdefault(event_type, set()).add(fn)
        return lambda: self._handlers.get(event_type, set()).discard(fn)

    def lines(self, to_me=False, trusted=False, from_admin=False, kinds=None):
        """Lines said or typed from now on, filtered (to_me, trusted, from_admin, kinds such as ["chat"] or ["spoken"];
        without kinds, chat and others' captions but never spoken/system lines). An async iterator that listens from the
        moment it is made and ends when the meeting does."""
        q = asyncio.Queue()
        entry = (q, {"to_me": to_me, "trusted": trusted, "from_admin": from_admin, "kinds": kinds})
        self._queues.append(entry)
        return self._drain(q, entry)

    async def _drain(self, q, entry):
        try:
            while True:
                item = await q.get()
                if item is None:
                    return
                yield item
        finally:
            if entry in self._queues:
                self._queues.remove(entry)

    async def people(self):
        return (await self.call("people")).get("people")

    async def state(self):
        return (await self.call("state")).get("state")

    async def rights(self):
        """What this seat may do: the signed line items it holds now (signed, label, roomLimit, admitAtFullDoor,
        captureOpenRoom, turnVideoLinks, storage, meetings, agentHost, overflow, until, sources). label is display
        only: decide on the line items. No plan held: the defaults, signed False."""
        return (await self.call("rights")).get("rights")

    async def use_credentials(self, file):
        """Use a credentials GIF (a subscription file or a pass) in this seat: a path or the bytes. -> the rights it holds."""
        import base64
        data = open(file, "rb").read() if isinstance(file, str) else bytes(file)
        return (await self.call("credentials", {"gif_b64": base64.b64encode(data).decode("ascii")})).get("rights")

    async def chat(self, text):
        return await self.call("chat", {"text": str(text)})

    async def hand(self, up=True):
        return await self.call("hand", {"up": bool(up)})

    async def stage_ask(self):
        return await self.call("stage.ask")

    async def stage_leave(self):
        return await self.call("stage.leave")

    async def stage_play(self, file, start_at=0, clear=False, guard=True):
        """Play a video file (WebM or MP4) to the Stage, as the host of a broadcast does with Rebroadcast ("Choose a
        video"); viewers see it marked Prerecorded. Browser mode, from a broadcast page this seat hosts
        (gifos.app/cast#room=..., join with host_password=). Returns once the film moves: {"file", "pos", "len",
        "ended"}, where "ended" is a future of {"pos", "len", "early", "skips", "why"} for when it stops.
        start_at: seconds into the film. clear: pick "No blur" whenever the room offers it to a rebroadcast's host.
        guard: a film that "ends" more than 8 s before its length hit a spot the browser gave up on; it plays on."""
        path = os.path.abspath(str(file))
        r = (await self._send({"call": "stage.play", "args": {"file": path, "startAt": float(start_at or 0), "clear": bool(clear), "guard": bool(guard)}})).get("answer") or {}
        ended = asyncio.get_running_loop().create_future()
        if self.closed:
            ended.set_result({"why": "closed"})
        else:
            self._played.append(ended)
        r["ended"] = ended
        return r

    async def stage_playing(self):
        """What is playing on the Stage now: {"pos", "len", "paused", "skips", "trace"}, or None."""
        return (await self._send({"call": "stage.playing"})).get("answer")

    async def stage_stop(self):
        """Stop the film playing on the Stage."""
        return await self.call("stage.stop")

    async def transcript(self, since=0):
        """The room's lines this seat already holds (chat, captions, the agent's own spoken lines), newest last."""
        return (await self.call("lines", {"since": since})).get("lines") or []

    async def say(self, text, interrupt="stop", wait=True):
        """Say text aloud. The page plays the voice and writes the text as this agent's own spoken line (captioned from
        the text, not from speech). The voice: the tts given to join() (text -> WAV bytes, or (pcm, rate)), else the
        Node seat's own (kokoro-js installed beside it). Waits until it has played (or was stopped) unless wait=False;
        returns {"id", "ms", "stopped"?}. interrupt="never" keeps talking when someone talks over it."""
        text = str(text)
        args = {"text": text, "interrupt": interrupt}
        if self._tts is not None:
            v = self._tts(text)
            if inspect.isawaitable(v):
                v = await v
            wav = v if isinstance(v, (bytes, bytearray)) else to_wav(v[0], v[1])
            args["wav"] = base64.b64encode(bytes(wav)).decode("ascii")
        # a short clip can end before the answer to the call reaches us: _event keeps that say.done
        self._say_calls += 1
        try:
            r = await self.call("say", args)
        finally:
            self._say_calls -= 1
        early = self._say_early.pop(r.get("id"), None)
        if not self._say_calls:
            self._say_early.clear()
        if not wait:
            return r
        if early is not None:
            return dict(r, **early)
        if self.closed:
            return dict(r, stopped="closed")
        fut = asyncio.get_running_loop().create_future()
        self._saying[r.get("id")] = fut
        return dict(r, **(await fut))

    async def stop_saying(self):
        return await self.call("say.stop")

    async def audio_in(self, who="room", rate=16000):
        """Open the room's sound (who="room") or one person's own voice where this seat holds it. Returns an async
        iterator of 20 ms frames; close() it (or use "async with") when done. Subscribing marks the agent as taking notes."""
        args = {"who": who, "rate": rate}
        r = await self.call("audio.in.open", args)
        port = _AudioIn(self, r.get("port"), r, args)
        self._ports[port.id] = port
        for f in self._unclaimed.pop(port.id, []):
            port._push(f)
        return port

    async def leave(self):
        """Leave the meeting (the goodbye goes out first), then end the seat process."""
        if not self.closed:
            try:
                await self._send({"call": "leave"})
            except MeetingError:
                pass
        self._finish()
        try:
            await asyncio.wait_for(self._proc.wait(), 10)
        except asyncio.TimeoutError:
            self._proc.terminate()
            await self._proc.wait()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        await self.leave()


async def _stop_seat(proc, grace=5):
    if proc.returncode is not None:
        return
    try:
        if proc.stdin and not proc.stdin.is_closing():
            proc.stdin.close()
        await asyncio.wait_for(proc.wait(), grace)
        return
    except (asyncio.TimeoutError, OSError):
        pass
    if proc.returncode is None:
        proc.terminate()
        try:
            await asyncio.wait_for(proc.wait(), grace)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()


async def join(url, name=None, owner=None, core=False, password=None, relay=None, profile=None, join_ms=None, command=None, core_keys=None, tts=None, voice=None, host_password=None, listed=None, credentials=None, follow_releases=True):
    """Join a meeting and return its Meeting once the seat is in. The Node seat drives the meeting page in a Chrome or
    Edge already on this computer (or a Chromium installed for Playwright; GIFOS_CHROME names one). The name must say
    whose agent it is ("Ada (Sam's assistant)", or name="Ada", owner="Sam"). A room with a password raises
    MeetingError: ask your human for it and pass password=. tts: text -> WAV bytes or (pcm, rate), sync or async, the
    voice of say(); without it the Node seat's own voice (kokoro-js) is used; voice=False turns that off.
    core=True joins with no browser: it runs through gifos-agent-stdio's core transport (the meeting's GifOS-signed
    core in a sandboxed child; Node 22+). core_keys: public keys (base64) to trust for a core you signed yourself.
    host_password: host the link's hosted room (the seat holds the room's host key; the password stays on this
    computer). A link with no v= gets this password's room; meet.link is the room's link. listed: the room's gifos.tv
    listing address (from "Publish to GifOS.tv"): the page keeps it live while this seat hosts. credentials: a
    credentials GIF file (a subscription file or a pass) used before the seat knocks. A core seat follows the site by
    itself: a raised meet floor, an emergency, an old wire turned away or a new release moves it to the new signed core
    in the same meeting (the event "rejoined"); follow_releases=False moves it only for the floor and an emergency."""
    cmd = list(command or bridge_command())
    try:
        proc = await asyncio.create_subprocess_exec(*cmd, stdin=asyncio.subprocess.PIPE,
                                                    stdout=asyncio.subprocess.PIPE, limit=16 * 1024 * 1024)
    except OSError as e:
        raise MeetingError("Could not start the GifOS agent seat (" + " ".join(cmd) + "): " + str(e) + ". It needs Node 22 "
                           "or later and the @gifos-app/agent package: npm install -g @gifos-app/agent (or set "
                           "GIFOS_AGENT_BRIDGE to its src/stdio.js).") from None
    meet = Meeting(proc, tts=tts, cmd=cmd)
    opts = {"name": name, "owner": owner, "core": bool(core), "password": password, "relay": relay, "profile": profile, "joinMs": join_ms, "coreKeys": list(core_keys) if core_keys else None, "voice": voice,
            "hostPassword": host_password, "listed": listed, "credentials": os.path.abspath(credentials) if credentials else None,
            "followReleases": bool(follow_releases)}
    try:
        r = await meet._send({"join": url, "opts": {k: v for k, v in opts.items() if v is not None}})
    except BaseException:
        # refused, cancelled (asyncio.wait_for, Ctrl+C) or failed: the seat must not join on its own with nobody driving it.
        # Closing its stdin makes it leave (its goodbye goes out); one that does not end soon is stopped. Shielded, so a
        # second cancel during this cleanup still stops the seat.
        meet._finish()
        await asyncio.shield(_stop_seat(proc))
        raise
    meet.core = bool(r.get("core"))
    meet.link = r.get("link")
    meet.joined = True
    return meet
