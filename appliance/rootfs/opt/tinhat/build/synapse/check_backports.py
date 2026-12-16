"""Run by provision.sh inside the built (or reused) Synapse image (python - < this file): exits 1 unless the image
carries every fix of build/synapse/backports/ (GHSA-6wjm, -27p5, -qcjr, -r66v, -95fh, -fp53, -8q93, our size limit
on the actions of built-in push rules, our rate limit on push rule writes, frozen m.mentions and its error answers, frozen power levels in the push
evaluator, /sync's stable `use_state_after` name) and the pinned Pillow / msgpack. The patched files must hash to the series' results (the same table as backports/FILES;
test_synapse_backports.py keeps the two equal), and each one's default .pyc must be a checked-hash cache of exactly
that source: this Python's magic number, the source's hash, and code equal to the source compiled here (a header
alone proves nothing about the code behind it). A few fixes are also checked by behaviour: a remote 401 / M_UNKNOWN_TOKEN is no longer relayed as such, the push rule limits exist with
upstream's defaults, the WorkerLock retry interval has its ceiling, a frozen m.mentions validates, /sync reads the stable
MSC4222 name first and the provisional one only without it, keys its response cache on both and answers the provisional
key exactly when the provisional name opted in."""
import ast
import hashlib
import importlib.metadata
import importlib.util
import marshal
import sys
from pathlib import Path

PATCHED = {
    "api/errors.py": "d55bdec66cf816bb4bdca92a865e491f86f67a36c94a72a9e711c5f845657bbc",
    "config/_base.pyi": "c376b8f2d4ceecb532a529f13b1403ec883a4d9c5d48dce98c7e78babdb1072c",
    "config/_util.py": "da8f079374b1acf25a0d7d8fc844282fab88659d61c337c984bca1380e3a6319",
    "config/homeserver.py": "76909ef35415322df47e9bfdc2f785c081ee63a6294368cce7cf2563de24bcd3",
    "config/push_rules.py": "20f83715f58802517e41f87e0e1aa5b1d8d403d63516b53bfbf010e92346985a",
    "events/validator.py": "350d2e4e7dc461be455295159b337cb4e06233d640f7f8ac94144bdf82246ef4",
    "federation/federation_server.py": "6d9cb4e02d75fd3c44bc4aa9079b0179104b5bd25896a715a1b95630349c5a4c",
    "handlers/federation.py": "6e01123f44196d9582ca2470f65f40010b470d08e44336292d6dcbf86db21f1d",
    "handlers/sync.py": "09278c74e70ce73b094ebced7d083a80c36a492f69734225aa3a6a7b0c902bf1",
    "handlers/worker_lock.py": "e1384fc2f85f1104ab5b8d99a23866826e21410bd3195f8ab578401138ac77ea",
    "http/site.py": "0a2d751f79a2efcc64aec30b5b892eb5917dcb6f16f16864be8acb932e171e2f",
    "push/bulk_push_rule_evaluator.py": "29bb31f2c9a8f904ae84458aba3891c2ff197e5c74269d17ce659f33e8910594",
    "replication/http/_base.py": "9ed4f374252b22bfdf8adaafdb94453f95daacd545c33c869e34a43367038a26",
    "rest/client/push_rule.py": "5d0c543ffe3342985f17463c3c1e75c18391cdf4d051184e57ab85bda65131c6",
    "rest/client/sync.py": "aa4f8083546c5b1159cc5c1656fc71f0bbe509f94f8b0059d4eeca4c01444b03",
    "storage/databases/main/event_federation.py": "091fc74081f2119c4dfa0d5468136287a8a647ecf4f7a4d5fddc680837c2fb01",
    "storage/databases/main/push_rule.py": "17e4b96123d6fabdbf664123acfa135525743724aa4415b1eacc6948901ef5f1",
}
PINS = {"pillow": "13.0.0", "msgpack": "1.2.4"}


def cache_problem(f: Path, data: bytes) -> str:
    pyc = Path(importlib.util.cache_from_source(str(f)))
    b = pyc.read_bytes() if pyc.is_file() else b""
    if len(b) <= 16 or b[:4] != importlib.util.MAGIC_NUMBER:
        return "no .pyc for this Python"
    if int.from_bytes(b[4:8], "little") != 0b11 or b[8:16] != importlib.util.source_hash(data):
        return "its .pyc isn't a checked-hash one of this source"
    try:
        cached = marshal.loads(b[16:])
    except (EOFError, ValueError, TypeError):
        return "its .pyc doesn't load"
    if cached != compile(data, str(f), "exec", dont_inherit=True):
        return "its .pyc holds other code than its source"
    return ""


def built_in_rules_limited(src: str) -> bool:
    """set_push_rule_actions' branch for built-in rules: first the size, then a refusal when it is over the limit."""
    for fn in ast.walk(ast.parse(src)):
        if not (isinstance(fn, ast.FunctionDef) and fn.name == "set_push_rule_actions_txn"):
            continue
        for node in fn.body:
            if isinstance(node, ast.If) and isinstance(node.test, ast.Name) and node.test.id == "is_default_rule":
                b = node.body
                return (len(b) >= 3 and isinstance(b[0], ast.Assign) and isinstance(b[0].value, ast.Call)
                        and getattr(b[0].value.func, "id", "") == "_push_rule_size_for_limits"
                        and isinstance(b[1], ast.If) and isinstance(b[1].test, ast.Compare)
                        and isinstance(b[1].test.ops[0], ast.Gt) and isinstance(b[1].body[0], ast.Raise))
    return False


def asks_the_limiter(stmt: ast.stmt) -> bool:
    call = stmt.value.value if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Await) else None
    want = "self._write_ratelimiter.ratelimit(requester)"
    return isinstance(call, ast.Call) and ast.dump(call) == ast.dump(ast.parse(want, mode="eval").body)


def writes_rate_limited(src: str) -> bool:
    """PushRuleRestServlet's on_PUT and on_DELETE: the statement before the linearizer asks the rate limiter."""
    for cls in ast.walk(ast.parse(src)):
        if isinstance(cls, ast.ClassDef) and cls.name == "PushRuleRestServlet":
            handlers = {f.name: f for f in cls.body if isinstance(f, ast.AsyncFunctionDef)}
            for name in ("on_PUT", "on_DELETE"):
                body = handlers[name].body if name in handlers else []
                at = next((i for i, n in enumerate(body) if isinstance(n, ast.AsyncWith)), 0)
                if at == 0 or "_push_rule_linearizer" not in ast.dump(body[at].items[0]) or not asks_the_limiter(body[at - 1]):
                    return False
            return True
    return False


def _calls(node: ast.AST, name: str) -> list[ast.Call]:
    return [n for n in ast.walk(node) if isinstance(n, ast.Call) and getattr(n.func, "id", getattr(n.func, "attr", "")) == name]


def _bool_param(call: ast.Call) -> str:
    """parse_boolean(request, "<name>", default=False) -> "<name>" ("" for anything else)."""
    ok = (len(call.args) == 2 and isinstance(call.args[1], ast.Constant) and isinstance(call.args[1].value, str)
          and [(k.arg, getattr(k.value, "value", None)) for k in call.keywords] == [("default", False)])
    return call.args[1].value if ok else ""


def sync_stable_name(rest_src: str, handler_src: str) -> list[str]:
    """0011 (upstream 3c46a1095) by structure: SyncConfig has `use_unstable_state_after_name = False`; on_GET parses the
    stable `use_state_after` first, sets `use_unstable_state_after_name = False` before the guard, and reads the
    provisional name only under `if not use_state_after:` (setting both flags), with no other assignment to either flag
    and no feature lookup left; the response cache key (assigned once) carries both flags; the one SyncConfig gets both
    flags by name; encode_room assigns `state_key_name` only inside the one if that answers the provisional key exactly
    when that flag is set, `state_after` otherwise."""
    bad = []
    cfg = next((n for n in ast.walk(ast.parse(handler_src)) if isinstance(n, ast.ClassDef) and n.name == "SyncConfig"), None)
    field = next((s for s in (cfg.body if cfg else []) if isinstance(s, ast.AnnAssign)
                  and getattr(s.target, "id", "") == "use_unstable_state_after_name"), None)
    if not (field and getattr(field.annotation, "id", "") == "bool" and isinstance(field.value, ast.Constant)
            and field.value.value is False):
        bad.append("SyncConfig without use_unstable_state_after_name = False")
    tree = ast.parse(rest_src)
    cls = next((n for n in ast.walk(tree) if isinstance(n, ast.ClassDef) and n.name == "SyncRestServlet"), None)
    fns = {f.name: f for f in (cls.body if cls else []) if isinstance(f, (ast.FunctionDef, ast.AsyncFunctionDef))}
    on_get = fns.get("on_GET")
    if on_get is None:
        return bad + ["SyncRestServlet.on_GET missing"]
    body = on_get.body
    first = next((i for i, s in enumerate(body) if isinstance(s, ast.Assign) and [getattr(t, "id", "") for t in s.targets] == ["use_state_after"]
                  and isinstance(s.value, ast.Call) and _bool_param(s.value) == "use_state_after"), None)
    guard = next((i for i, s in enumerate(body) if isinstance(s, ast.If) and isinstance(s.test, ast.UnaryOp)
                  and isinstance(s.test.op, ast.Not) and getattr(s.test.operand, "id", "") == "use_state_after"), None)
    if first is None or guard is None or guard < first:
        bad.append("/sync doesn't read the stable use_state_after first")
    else:
        inner = body[guard].body
        ok = (len(inner) == 1 and isinstance(inner[0], ast.Assign)
              and sorted(getattr(t, "id", "") for t in inner[0].targets) == ["use_state_after", "use_unstable_state_after_name"]
              and isinstance(inner[0].value, ast.Call) and _bool_param(inner[0].value) == "org.matrix.msc4222.use_state_after")
        if not ok:
            bad.append("/sync reads the provisional name other than only without the stable one")
    def assigns(node: ast.AST, name: str) -> list[ast.Assign]:
        return [n for n in ast.walk(node) if isinstance(n, ast.Assign)
                and any(getattr(t, "id", "") == name for t in n.targets)]
    init = next((i for i, s in enumerate(body) if s in assigns(on_get, "use_unstable_state_after_name")
                 and isinstance(s.value, ast.Constant) and s.value.value is False), None)
    if init is None or guard is None or init > guard:
        bad.append("/sync doesn't set use_unstable_state_after_name = False before reading the provisional name")
    if len(assigns(on_get, "use_unstable_state_after_name")) != 2 or len(assigns(on_get, "use_state_after")) != 2:
        bad.append("/sync assigns a state_after flag somewhere else")
    names = [_bool_param(c) for c in _calls(on_get, "parse_boolean")]
    if sorted(n for n in names if "state_after" in n) != ["org.matrix.msc4222.use_state_after", "use_state_after"]:
        bad.append(f"/sync parses {names}")
    if "MSC4222" in ast.dump(on_get):
        bad.append("/sync still asks the MSC4222 feature")
    if len(assigns(on_get, "request_key")) != 1:
        bad.append("the /sync response cache key is assigned more than once")
    key = next((s for s in body if isinstance(s, ast.Assign) and [getattr(t, "id", "") for t in s.targets] == ["request_key"]), None)
    elts = [getattr(e, "id", "") for e in getattr(key.value, "elts", [])] if key else []
    if not {"use_state_after", "use_unstable_state_after_name"} <= set(elts):
        bad.append("the /sync response cache key lacks a state_after flag")
    sc = [c for c in _calls(on_get, "SyncConfig")]
    kw = {k.arg: getattr(k.value, "id", "") for k in sc[0].keywords} if len(sc) == 1 else {}
    if not (kw.get("use_state_after") == "use_state_after" and kw.get("use_unstable_state_after_name") == "use_unstable_state_after_name"):
        bad.append("SyncConfig built without use_unstable_state_after_name")
    enc = fns.get("encode_room")
    want = ast.dump(ast.parse(
        "if sync_config.use_state_after:\n"
        "    if sync_config.use_unstable_state_after_name:\n"
        "        state_key_name = 'org.matrix.msc4222.state_after'\n"
        "    else:\n"
        "        state_key_name = 'state_after'\n"
        "else:\n"
        "    state_key_name = 'state'\n").body[0])
    if enc is None or not any(isinstance(s, ast.If) and ast.dump(s) == want for s in ast.walk(enc)):
        bad.append("encode_room doesn't pick the state key by the name the client used")
    elif len(assigns(enc, "state_key_name")) != 3:
        bad.append("encode_room assigns state_key_name outside the if that picks it")
    return bad


def main() -> int:
    import synapse

    problems = []
    if synapse.__version__ != "1.145.0":
        problems.append(f"synapse {synapse.__version__}, not 1.145.0")
    root = Path(importlib.util.find_spec("synapse").submodule_search_locations[0])
    for rel, want in PATCHED.items():
        f = root / rel
        data = f.read_bytes() if f.is_file() else b""
        if hashlib.sha256(data).hexdigest() != want:
            problems.append(f"{rel}: not the backported file")
            continue
        if rel.endswith(".py"):
            problem = cache_problem(f, data)
            if problem:
                problems.append(f"{rel}: {problem}")
    rules = root / "storage/databases/main/push_rule.py"
    if not built_in_rules_limited(rules.read_text() if rules.is_file() else ""):
        problems.append("built-in push rules without the size limit")
    servlet = root / "rest/client/push_rule.py"
    if not writes_rate_limited(servlet.read_text() if servlet.is_file() else ""):
        problems.append("push rule writes without the rate limit")
    rest_sync, handler_sync = root / "rest/client/sync.py", root / "handlers/sync.py"
    problems += sync_stable_name(rest_sync.read_text() if rest_sync.is_file() else "",
                                 handler_sync.read_text() if handler_sync.is_file() else "")
    for name, ver in PINS.items():
        dists = [d for d in importlib.metadata.distributions() if (d.metadata["Name"] or "").lower() == name]
        if [d.version for d in dists] != [ver]:
            problems.append(f"{name}: {[d.version for d in dists]}, want exactly [{ver!r}]")
    import msgpack
    import PIL

    if PIL.__version__ != PINS["pillow"] or ".".join(map(str, msgpack.version)) != PINS["msgpack"]:
        problems.append(f"loaded pillow {PIL.__version__} / msgpack {msgpack.version}")
    if not problems:
        import jsonschema
        from immutabledict import immutabledict

        from synapse.api.errors import Codes, HttpResponseException
        from synapse.config.push_rules import PushRulesConfig  # noqa: F401  (GHSA-fp53's config section)
        from synapse.events.validator import MENTIONS_SCHEMA, MENTIONS_VALIDATOR, _validation_error_to_api_error
        from synapse.handlers import worker_lock
        from synapse.rest.client.push_rule import _PUSH_RULE_WRITE_LIMIT as w

        e = HttpResponseException(401, "Unauthorized", b'{"errcode": "M_UNKNOWN_TOKEN", "error": "x"}')
        err = e.to_synapse_error()
        if err.code != 400 or err.errcode != Codes.UNKNOWN:
            problems.append(f"a remote 401 still reaches clients as {err.code} {err.errcode}")
        if (w.per_second, w.burst_count) != (0.2, 100):
            problems.append(f"push rule write limit {w.per_second}/s burst {w.burst_count}")
        if worker_lock.WORKER_LOCK_MAX_RETRY_INTERVAL.as_secs() != 60:
            problems.append("WorkerLock retry interval without its 60 s ceiling")
        try:
            jsonschema.validate(immutabledict({"user_ids": ("@a:b",), "room": False}), MENTIONS_SCHEMA, cls=MENTIONS_VALIDATOR)
        except jsonschema.ValidationError:
            problems.append("a frozen m.mentions is refused")
        for bad in ({"user_ids": "@a:b"}, {"user_ids": (1,)}):
            try:
                jsonschema.validate(immutabledict(bad), MENTIONS_SCHEMA, cls=MENTIONS_VALIDATOR)
                problems.append(f"a bad m.mentions is accepted: {bad}")
            except jsonschema.ValidationError as e:
                if _validation_error_to_api_error(e).code != 400:
                    problems.append(f"a bad m.mentions isn't a 400: {bad}")
    if problems:
        print("synapse image without the backports: " + "; ".join(problems), file=sys.stderr)
        return 1
    print(f"synapse image: {len(PATCHED)} backported files, pillow {PINS['pillow']}, msgpack {PINS['msgpack']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
