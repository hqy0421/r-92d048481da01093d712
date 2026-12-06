"""Tests for the two-line solo drill (独练) carved out of a main rehearsal."""

import io
import math
import struct
import unittest
import wave

import test_practice

from practiceturn.adapter import LocalAdapter, Suggestion
from practiceturn.rehearsal.drill import Drill
from practiceturn.server import PACKAGE
from practiceturn.session import Conflict, Rehearsal
from practiceturn.script import Script


def tiny_wav(frequency=440):
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as sound:
        sound.setnchannels(1)
        sound.setsampwidth(2)
        sound.setframerate(8000)
        frames = bytearray()
        for index in range(400):
            frames.extend(struct.pack("<h", int(3000 * math.sin(2 * math.pi * frequency * index / 8000))))
        sound.writeframes(bytes(frames))
    return buffer.getvalue()


class DrillEngineTests(unittest.TestCase):
    def setUp(self):
        self.script = Script(PACKAGE / "data" / "show.json")
        self.engine = Drill(self.script, LocalAdapter())

    def parent_at_mid(self, clock=None):
        main = Rehearsal(self.script, LocalAdapter(), clock=clock or (lambda: 1000))
        parent = main.start("jetty", "灯塔员")
        main.apply(parent, "confirm", {"line_id": "lamp-in", "reading": "灯还亮吗"})
        main.apply(parent, "partner", {"line_id": "rope-down"})
        main.apply(parent, "partner", {"line_id": "clock-start"})
        return main, parent

    def test_entry_snapshot_keeps_exchanges_and_targets_ready(self):
        _main, parent = self.parent_at_mid()
        drill = self.engine.create(parent, ["rope-heard", "clock-heard"])
        self.assertEqual(drill["kind"], "drill")
        self.assertEqual(drill["parent"], parent["id"])
        self.assertEqual(drill["targets"], ["rope-heard", "clock-heard"])
        self.assertEqual(drill["baseline"], ["lamp-in", "rope-down", "clock-start"])
        self.assertEqual([event["line_id"] for event in drill["context"]],
                         ["lamp-in", "rope-down", "clock-start"])
        view = self.engine.view(drill)
        self.assertEqual([row["id"] for row in view["target_status"]],
                         ["rope-heard", "clock-heard"])
        self.assertTrue(all(row["state"] == "ready" for row in view["target_status"]))
        self.assertEqual([line["id"] for line in view["available"]],
                         ["rope-heard", "clock-heard"])

    def test_missing_prerequisite_still_blocks_confirm(self):
        main = Rehearsal(self.script, LocalAdapter())
        parent = main.start("jetty", "灯塔员")
        drill = self.engine.create(parent, ["rope-heard", "step"])
        states = {row["line"].id: row["state"] for row in self.engine.target_rows(drill)}
        self.assertEqual(states, {"rope-heard": "locked", "step": "locked"})
        step_row = next(row for row in self.engine.target_rows(drill) if row["line"].id == "step")
        self.assertEqual(step_row["missing"], ["cross"])
        with self.assertRaises(Conflict):
            self.engine.apply(drill, "confirm",
                              {"line_id": "rope-heard", "reading": "我听见了"})
        # Confirming one target cannot manufacture the partner prerequisite of
        # the other selected reply (cross is not part of the drill).
        _main, mid_parent = self.parent_at_mid()
        drill2 = self.engine.create(mid_parent, ["rope-heard", "step"])
        self.engine.apply(drill2, "confirm",
                          {"line_id": "rope-heard", "reading": "我听见了"})
        step_row = next(row for row in self.engine.target_rows(drill2) if row["line"].id == "step")
        self.assertEqual(step_row["state"], "locked")
        self.assertEqual(step_row["missing"], ["cross"])

    def test_two_confirms_finish_run_and_restart_keeps_each_run(self):
        _main, parent = self.parent_at_mid()
        drill = self.engine.create(parent, ["rope-heard", "clock-heard"])
        first = self.engine.apply(drill, "confirm",
                                  {"line_id": "rope-heard", "reading": "我听见了"})
        self.assertEqual(drill["takes"][-1]["status"], "active")
        second = self.engine.apply(drill, "confirm",
                                   {"line_id": "clock-heard", "reading": "我听见了"})
        self.assertEqual(first["kind"], "actor")
        self.assertEqual(second["line_id"], "clock-heard")
        self.assertEqual(drill["takes"][-1]["status"], "finished")
        self.assertEqual([event["line_id"] for event in drill["takes"][0]["events"]],
                         ["rope-heard", "clock-heard"])
        # The parent room is never touched by drill transitions.
        self.assertEqual([event["line_id"] for event in parent["takes"][-1]["events"]],
                         ["lamp-in", "rope-down", "clock-start"])
        self.assertEqual(parent["revision"], 0)
        self.engine.apply(drill, "restart", {})
        self.assertEqual([take["status"] for take in drill["takes"]],
                         ["finished", "active"])
        self.assertEqual(drill["takes"][1]["number"], 2)
        self.assertEqual(drill["takes"][1]["events"], [])
        self.engine.apply(drill, "confirm",
                          {"line_id": "clock-heard", "reading": "我听见了"})
        self.engine.apply(drill, "confirm",
                          {"line_id": "rope-heard", "reading": "我听见了"})
        self.assertEqual(drill["takes"][1]["status"], "finished")
        self.assertEqual([event["line_id"] for event in drill["takes"][1]["events"]],
                         ["clock-heard", "rope-heard"])

    def test_create_requires_exactly_two_distinct_own_role_lines(self):
        _main, parent = self.parent_at_mid()
        for bad in (["rope-heard"],
                    ["rope-heard", "clock-heard", "step"],
                    ["rope-heard", "rope-heard"],
                    ["ghost-line", "clock-heard"],
                    ["rope-down", "clock-start"]):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    self.engine.create(parent, bad)

    def test_suggest_cannot_reach_locked_or_untargeted_lines(self):
        class NoisyAdapter:
            def suggest(self, reading, lines):
                return [Suggestion("step", 1.0, reading),
                        Suggestion("rope-heard", 1.0, reading)]

        engine = Drill(self.script, NoisyAdapter())
        _main, parent = self.parent_at_mid()
        drill = engine.create(parent, ["rope-heard", "clock-heard"])
        self.assertEqual([item["line_id"] for item in engine.suggest(drill, "我听见了")],
                         ["rope-heard"])

    def test_pause_time_is_excluded_from_drill_event_time(self):
        tick = [1000]
        engine = Drill(self.script, LocalAdapter(), clock=lambda: tick[0])
        _main, parent = self.parent_at_mid(clock=lambda: tick[0])
        drill = engine.create(parent, ["rope-heard", "clock-heard"])
        tick[0] = 1300
        engine.apply(drill, "pause", {})
        tick[0] = 3300
        engine.apply(drill, "resume", {})
        tick[0] = 3500
        event = engine.apply(drill, "confirm",
                             {"line_id": "rope-heard", "reading": "我听见了"})
        self.assertEqual(event["at_ms"], 500)


class DrillHttpTests(test_practice.HttpTests):
    def progress_to_mid(self):
        self.action("confirm", line_id="lamp-in", reading="灯还亮吗")
        self.action("partner", line_id="rope-down")
        self.action("partner", line_id="clock-start")

    def create_drill(self, targets=("rope-heard", "clock-heard"), revision=None):
        status, drill = self.call(
            self.path + "/drills",
            {"revision": self.room["revision"] if revision is None else revision,
             "targets": list(targets)})
        self.assertEqual(status, 201, drill)
        return drill

    def drill_call(self, did, name, payload):
        return self.call("/api/rooms/" + did + "/" + name, payload)

    def test_drill_isolation_each_run_and_recording_replay_separately(self):
        self.progress_to_mid()
        parent_revision = self.room["revision"]
        drill = self.create_drill()
        did = drill["id"]
        dpath = "/api/rooms/" + did
        self.assertEqual(drill["kind"], "drill")
        self.assertEqual([line["id"] for line in drill["available"]],
                         ["rope-heard", "clock-heard"])

        status, matches = self.drill_call(
            did, "suggest", {"revision": drill["revision"], "reading": "我听见了"})
        self.assertEqual(status, 200, matches)
        self.assertEqual([item["line_id"] for item in matches],
                         ["rope-heard", "clock-heard"])

        status, result = self.drill_call(
            did, "confirm",
            {"revision": drill["revision"], "line_id": "rope-heard", "reading": "我听见了"})
        self.assertEqual(status, 200, result)
        event_one = result["event"]
        drill = result["room"]
        status, result = self.drill_call(
            did, "confirm",
            {"revision": drill["revision"], "line_id": "clock-heard", "reading": "我听见了"})
        self.assertEqual(status, 200, result)
        event_two = result["event"]
        drill = result["room"]
        self.assertEqual(drill["status"], "finished")

        # Leaving the drill: the parent view is exactly where entry left it.
        status, parent = self.call(self.path)
        self.assertEqual(status, 200)
        self.assertEqual(parent["revision"], parent_revision)
        self.assertEqual(parent["completed"], ["lamp-in", "rope-down", "clock-start"])
        blocked, body = self.call(self.path + "/partner",
                                  {"revision": parent["revision"], "line_id": "cross"})
        self.assertEqual(blocked, 409)
        self.assertIn("不能接", body["error"])

        # Recordings attach to the drill events and replay byte-for-byte.
        wav_one, wav_two, wav_three = tiny_wav(440), tiny_wav(550), tiny_wav(660)
        self.assertEqual(self.call(dpath + "/audio/" + event_one["id"], wav_one, "audio/wav")[0], 200)
        self.assertEqual(self.call(dpath + "/audio/" + event_two["id"], wav_two, "audio/wav")[0], 200)
        self.assertEqual(self.call(dpath + "/audio/" + event_one["id"])[1], wav_one)
        self.assertEqual(self.call(dpath + "/audio/" + event_two["id"])[1], wav_two)

        # A second 遍 starts a fresh take; its events and recording are separate.
        status, result = self.drill_call(did, "restart", {"revision": drill["revision"]})
        self.assertEqual(status, 200, result)
        drill = result["room"]
        self.assertEqual([take["status"] for take in self.call(dpath + "/review")[1]],
                         ["finished", "active"])
        status, result = self.drill_call(
            did, "confirm",
            {"revision": drill["revision"], "line_id": "rope-heard", "reading": "我听见了"})
        self.assertEqual(status, 200, result)
        event_three = result["event"]
        drill = result["room"]
        status, result = self.drill_call(
            did, "confirm",
            {"revision": drill["revision"], "line_id": "clock-heard", "reading": "我听见了"})
        self.assertEqual(status, 200, result)
        event_four = result["event"]
        self.assertEqual(self.call(dpath + "/audio/" + event_three["id"], wav_three, "audio/wav")[0], 200)

        review = self.call(dpath + "/review")[1]
        self.assertEqual([take["number"] for take in review], [1, 2])
        self.assertEqual([len(take["entries"]) for take in review], [2, 2])
        audio_marks = [[entry.get("audio") for entry in take["entries"]] for take in review]
        self.assertEqual(audio_marks, [["recording", "recording"], ["recording", None]])
        self.assertEqual(self.call(dpath + "/audio/" + event_three["id"])[1], wav_three)
        missing_audio, _ = self.call(dpath + "/audio/" + event_four["id"])
        self.assertEqual(missing_audio, 404)
        # The first run's recording is untouched by the second run.
        self.assertEqual(self.call(dpath + "/audio/" + event_one["id"])[1], wav_one)

        # Drill history lists the session with its run count.
        status, listing = self.call(self.path + "/drills")
        self.assertEqual(status, 200)
        self.assertEqual(len(listing["drills"]), 1)
        summary = listing["drills"][0]
        self.assertEqual(summary["id"], did)
        self.assertEqual(summary["targets"], ["rope-heard", "clock-heard"])
        self.assertEqual(summary["runs"], 2)
        self.assertEqual(summary["status"], "finished")

        # The main scene can still run its own two confirms and merge to cross.
        self.action("confirm", line_id="clock-heard", reading="我听见了")
        self.action("confirm", line_id="rope-heard", reading="我听见了")
        self.action("partner", line_id="cross")
        self.action("confirm", line_id="step", reading="我过来了")
        self.assertEqual(self.room["status"], "finished")

    def test_locked_selection_and_bad_requests(self):
        drill = self.create_drill(targets=["rope-heard", "clock-heard"])
        did = drill["id"]
        self.assertEqual({row["state"] for row in drill["target_status"]}, {"locked"})
        blocked, body = self.drill_call(
            did, "confirm",
            {"revision": drill["revision"], "line_id": "rope-heard", "reading": "我听见了"})
        self.assertEqual(blocked, 409)
        self.assertIn("不能接", body["error"])

        stale, body = self.call(
            self.path + "/drills",
            {"revision": self.room["revision"] + 99,
             "targets": ["rope-heard", "clock-heard"]})
        self.assertEqual(stale, 409, body)

        for targets in (["rope-heard"], ["rope-heard", "rope-heard"],
                        ["rope-down", "clock-start"], ["ghost", "clock-heard"]):
            status, body = self.call(self.path + "/drills",
                                     {"revision": self.room["revision"], "targets": targets})
            self.assertEqual(status, 400, (targets, body))

    def test_drill_revision_conflict(self):
        self.progress_to_mid()
        drill = self.create_drill()
        did = drill["id"]
        status, _ = self.drill_call(
            did, "confirm",
            {"revision": drill["revision"], "line_id": "rope-heard", "reading": "我听见了"})
        self.assertEqual(status, 200)
        stale, body = self.drill_call(
            did, "confirm",
            {"revision": drill["revision"], "line_id": "clock-heard", "reading": "我听见了"})
        self.assertEqual(stale, 409)
        self.assertIn("变化", body["error"])

    def test_context_snapshot_keeps_entry_hints_and_cue_audio(self):
        self.action("confirm", line_id="lamp-in", reading="灯还亮吗")
        self.action("hint", line_id="rope-down", hint="松绳示意")
        rope_event = self.action("partner", line_id="rope-down")
        self.action("partner", line_id="clock-start")

        drill = self.create_drill()
        did = drill["id"]
        snapshot_rope = next(event for event in drill["context"]
                             if event["line_id"] == "rope-down")
        self.assertEqual(snapshot_rope["hint"], "松绳示意")

        status, view = self.call("/api/rooms/" + did)
        self.assertEqual(status, 200)
        context = {event["line_id"]: event for event in view["context"]}
        self.assertEqual(context["rope-down"]["audio"], "cue")
        self.assertEqual(context["clock-start"]["audio"], "cue")
        self.assertIsNone(context["lamp-in"]["audio"])

        status, cue = self.call(self.path + "/audio/" + rope_event["id"])
        self.assertEqual(status, 200)
        self.assertTrue(cue.startswith(b"RIFF"))

        # Later parent edits/restarts do not rewrite the drill's 前情 snapshot.
        self.action("hint", line_id="rope-down", hint="换成拉绳")
        self.action("restart")
        status, view2 = self.call("/api/rooms/" + did)
        context2 = {event["line_id"]: event for event in view2["context"]}
        self.assertEqual(context2["rope-down"]["hint"], "松绳示意")
        self.assertEqual([event["line_id"] for event in view2["context"]],
                         ["lamp-in", "rope-down", "clock-start"])


if __name__ == "__main__":
    unittest.main()
