"""Two-line solo drills carved out of a main rehearsal's current progress.

A drill is a room-shaped record (stored in the same ``rooms`` table) with
``kind == "drill"``.  It snapshots the exchanges that had already happened in
the parent room's current take at entry: those events are the fixed 前情 for
every drill run (遍).  Only the two chosen role lines are practice targets;
their connectability is still validated by the script's ``after`` chains
against the snapshot baseline plus the current drill run's confirms.  A drill
never appends anything to its parent, so finishing both targets cannot unlock
the main scene's following partner lines.
"""

import time
from uuid import uuid4

from .session import Conflict


class Drill:
    def __init__(self, script, adapter, clock=None):
        self.script = script
        self.adapter = adapter
        self.clock = clock or (lambda: time.time_ns() // 1_000_000)

    def new_take(self, number):
        return {"number": number, "status": "active", "started": self.clock(),
                "paused_at": None, "paused_total": 0, "events": []}

    def create(self, parent, target_ids):
        scene = self.script.scene(parent["scene"])
        if not isinstance(target_ids, list) or len(target_ids) != 2:
            raise ValueError("独练需要从原场恰好选择两处回话。")
        if any(not isinstance(key, str) or not key.strip() for key in target_ids):
            raise ValueError("独练选择无效。")
        if len(set(target_ids)) != 2:
            raise ValueError("两处回话不能重复选择。")
        targets = []
        for key in target_ids:
            line = scene.line(key)
            if line.role != parent["role"]:
                raise ValueError("独练只练习当前角色的回话。")
            targets.append(line.id)
        parent_take = parent["takes"][-1]
        # Immutable snapshot of the exchanges already on stage at entry.
        context = [dict(event) for event in parent_take["events"]]
        baseline = []
        for event in parent_take["events"]:
            if event["line_id"] not in baseline:
                baseline.append(event["line_id"])
        return {
            "id": uuid4().hex,
            "kind": "drill",
            "parent": parent["id"],
            "scene": scene.id,
            "role": parent["role"],
            "revision": 0,
            "targets": targets,
            "baseline": baseline,
            "context": context,
            "hints": {},
            "takes": [self.new_take(1)],
        }

    def _current(self, room):
        return room["takes"][-1]

    def _state(self, room):
        current = self._current(room)
        done = {event["line_id"] for event in current["events"]}
        effective = set(room["baseline"]) | done
        return current, done, effective

    def target_rows(self, room):
        scene = self.script.scene(room["scene"])
        _current, done, effective = self._state(room)
        rows = []
        for key in room["targets"]:
            line = scene.line(key)
            if key in done:
                state = "done"
            elif all(required in effective for required in line.after):
                state = "ready"
            else:
                state = "locked"
            missing = [required for required in line.after if required not in effective]
            rows.append({"line": line, "state": state, "missing": missing})
        return rows

    def available(self, room):
        return tuple(row["line"] for row in self.target_rows(room) if row["state"] == "ready")

    def view(self, room):
        current, done, _effective = self._state(room)
        rows = self.target_rows(room)
        return {
            "id": room["id"],
            "revision": room["revision"],
            "kind": "drill",
            "scene": room["scene"],
            "role": room["role"],
            "parent": room["parent"],
            "status": current["status"],
            "take": current["number"],
            "targets": list(room["targets"]),
            "baseline": list(room["baseline"]),
            "context": list(room["context"]),
            "target_status": [
                {"id": row["line"].id, "state": row["state"], "missing": row["missing"],
                 "missing_text": [self.script.scene(room["scene"]).line(key).text
                                  for key in row["missing"]]}
                for row in rows
            ],
            "available": [
                {"id": line.id, "role": line.role, "text": line.text, "hint": line.hint}
                for row in rows if row["state"] == "ready" for line in [row["line"]]
            ],
            "completed": [event["line_id"] for event in current["events"]],
            "hint_overrides": {},
        }

    def summary(self, room):
        current = self._current(room)
        return {
            "id": room["id"],
            "scene": room["scene"],
            "role": room["role"],
            "parent": room["parent"],
            "targets": list(room["targets"]),
            "take": current["number"],
            "status": current["status"],
            "runs": len(room["takes"]),
            "completed": [event["line_id"] for event in current["events"]],
        }

    def summaries(self, rooms):
        return [self.summary(room) for room in rooms]

    def suggest(self, room, reading):
        if not isinstance(reading, str) or not reading.strip() or len(reading) > 500:
            raise ValueError("请输入 1 到 500 个字符的选读片段。")
        lines = self.available(room)
        eligible = {line.id for line in lines}
        return [asdict_candidate(candidate) for candidate in
                self.adapter.suggest(reading, lines) if candidate.line_id in eligible]

    def append(self, room, line, reading=None, matched=None):
        take = self._current(room)
        events = take["events"]
        elapsed = max(0, self.clock() - take["started"] - take["paused_total"],
                      events[-1]["at_ms"] if events else 0)
        event = {
            "id": uuid4().hex, "line_id": line.id, "role": line.role, "text": line.text,
            "at_ms": elapsed, "kind": "actor" if reading is not None else "partner",
            "reading": reading, "matched": matched, "hint": None,
        }
        events.append(event)
        if all(target in {item["line_id"] for item in events} for target in room["targets"]):
            take["status"] = "finished"
        return event

    def apply(self, room, action, data):
        current = self._current(room)
        if action == "pause" and current["status"] == "active":
            current.update(status="paused", paused_at=self.clock())
        elif action == "resume" and current["status"] == "paused":
            current["paused_total"] += max(0, self.clock() - current["paused_at"])
            current.update(status="active", paused_at=None)
        elif action == "restart":
            if current["status"] != "finished":
                current["status"] = "archived"
            room["takes"].append(self.new_take(current["number"] + 1))
        elif action == "confirm":
            ready = {line.id: line for line in self.available(room)}
            key = data.get("line_id")
            if key not in ready:
                raise Conflict("这句独练回话目前不能接。")
            line = ready[key]
            reading = data.get("reading")
            matches = {item["line_id"]: item for item in self.suggest(room, reading)}
            if key in matches:
                return self.append(room, line, reading, matches[key])
            raise ValueError("请确认一个与选读片段相符的本角色候选。")
        else:
            raise Conflict("独练中不能执行此操作。")
        return None


def asdict_candidate(candidate):
    return {"line_id": candidate.line_id, "score": candidate.score, "matched": candidate.matched}
