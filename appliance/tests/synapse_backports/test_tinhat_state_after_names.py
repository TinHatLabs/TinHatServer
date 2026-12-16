"""Tin Hat (0011, upstream 3c46a1095 backported to 1.145.0): /sync's MSC4222 opt-in under both names, with
`msc4222_enabled: true` as every Tin Hat Server's template sets it.

The provisional name (what Tin Hat Web and the phone shells send) must answer exactly as before: the provisional key,
no `state`. The stable name (what the desktop's Matrix library sends) must answer `state_after`; before 0011 it was
ignored and the client got the classic `state` block. Both names together: the stable one wins (upstream's rule).
Fails without 0011: the stable and the both-names cases and the same-events case; passes on 1.145.0 + the series."""
import json

from twisted.internet.testing import MemoryReactor

import synapse.rest.admin
from synapse.rest.client import login, room, sync
from synapse.server import HomeServer
from synapse.types import JsonDict
from synapse.util.clock import Clock

from tests import unittest

PROVISIONAL = "org.matrix.msc4222.state_after"


class TinHatStateAfterNames(unittest.HomeserverTestCase):
    servlets = [synapse.rest.admin.register_servlets, login.register_servlets, room.register_servlets, sync.register_servlets]

    def default_config(self) -> JsonDict:
        config = super().default_config()
        config.setdefault("experimental_features", {})["msc4222_enabled"] = True
        return config

    def prepare(self, reactor: MemoryReactor, clock: Clock, hs: HomeServer) -> None:
        self.user_id = self.register_user("user", "password")
        self.tok = self.login(self.user_id, "password")
        self.room_id = self.helper.create_room_as(self.user_id, tok=self.tok)

    def _room(self, query: str, since: str | None = None) -> tuple[JsonDict, str]:
        url = f"/sync?{query}" + (f"&since={since}" if since else "")
        channel = self.make_request("GET", url, access_token=self.tok)
        self.assertEqual(channel.code, 200, channel.json_body)
        return channel.json_body["rooms"]["join"].get(self.room_id, {}), channel.json_body["next_batch"]

    def _keys(self, query: str) -> set[str]:
        return set(self._room(query)[0]) & {"state", "state_after", PROVISIONAL}

    def test_no_name_gives_state(self) -> None:
        self.assertEqual(self._keys("timeout=0"), {"state"})

    def test_provisional_name_keeps_its_key(self) -> None:
        self.assertEqual(self._keys("org.matrix.msc4222.use_state_after=true"), {PROVISIONAL})

    def test_stable_name_gives_state_after(self) -> None:
        self.assertEqual(self._keys("use_state_after=true"), {"state_after"})

    def test_both_names_give_the_stable_key(self) -> None:
        self.assertEqual(self._keys("use_state_after=true&org.matrix.msc4222.use_state_after=true"), {"state_after"})

    def test_false_stable_name_falls_back_to_the_provisional_one(self) -> None:
        self.assertEqual(self._keys("use_state_after=false&org.matrix.msc4222.use_state_after=true"), {PROVISIONAL})

    def test_the_two_names_carry_the_same_events(self) -> None:
        """An incremental sync across a topic change and a message: the stable answer's `state_after` holds exactly
        the events of the provisional answer's provisional key (same since token)."""
        _, since = self._room("timeout=0")
        self.helper.send_state(self.room_id, "m.room.topic", {"topic": "one"}, tok=self.tok)
        self.helper.send_state(self.room_id, "m.room.topic", {"topic": "two"}, tok=self.tok)
        self.helper.send(self.room_id, "after", tok=self.tok)
        prov, _ = self._room("org.matrix.msc4222.use_state_after=true", since)
        stable, _ = self._room("use_state_after=true", since)
        self.assertNotIn("state", stable)
        self.assertIn("state_after", stable, json.dumps(stable)[:400])
        ids = lambda evs: [e["event_id"] for e in evs["events"]]
        self.assertEqual(ids(stable["state_after"]), ids(prov[PROVISIONAL]))
        self.assertEqual([e["content"].get("topic") for e in stable["state_after"]["events"]], ["two"])
