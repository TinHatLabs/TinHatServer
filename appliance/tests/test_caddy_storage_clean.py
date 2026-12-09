"""Caddy's storage clean-up stays off in every Caddyfile that manages a certificate (templates.STORAGE_CLEAN_NOTE).

At start-up Caddy 2.10.2 deletes a stored certificate that expired more than 14 days ago while the renewal of that same
certificate is about to read it; the renewal then fails until Caddy restarts and the box serves its expired
certificate (a home-network box switched off for 20 days: 16 of 20 lab boots on 0.3.21; 0 of 20 with this setting).
The lab proof is lab/certrace/; this test keeps the setting in the templates.

Runs anywhere: the modules templates.py imports are stubbed.
    python3 -m unittest discover -s appliance/tests
"""
import importlib.util
import pathlib
import sys
import types
import unittest

PKG = pathlib.Path(__file__).resolve().parents[1] / "rootfs/opt/tinhat/manager/tinhat"


def load():
    saved = {k: v for k, v in sys.modules.items() if k == "tinhat" or k.startswith("tinhat.")}
    try:
        pkg = types.ModuleType("tinhat")
        pkg.__path__ = [str(PKG)]
        sys.modules["tinhat"] = pkg
        for m in ("config", "environment", "state"):
            sys.modules[f"tinhat.{m}"] = types.ModuleType(f"tinhat.{m}")
        hw = types.ModuleType("tinhat.hw")
        hw.addresses = lambda: ["192.168.1.30"]
        sys.modules["tinhat.hw"] = hw
        spec = importlib.util.spec_from_file_location("tinhat.templates", PKG / "templates.py")
        mod = importlib.util.module_from_spec(spec)
        sys.modules["tinhat.templates"] = mod
        spec.loader.exec_module(mod)
        return mod
    finally:
        for k in [k for k in sys.modules if k == "tinhat" or k.startswith("tinhat.")]:
            del sys.modules[k]
        sys.modules.update(saved)


templates = load()
ACME = {"server_url": "https://names.tinhat.dev", "username": "b0x-Id_123", "password": "s3cr3t-Url_Safe",
        "subdomain": "maplehouse"}
DIRECTORY = "https://acme-v02.api.letsencrypt.org/directory"
DNS = "\t\tdns cloudflare abc123\n"


def global_options(caddyfile: str) -> list[str]:
    """The top-level lines of the Caddyfile's global options block (the first block, a lone "{" at the start of a
    line): a line inside a nested block (servers { … }, pki { … }) is not one of them."""
    lines = caddyfile.splitlines()
    start = lines.index("{")
    out, depth = [], 1
    for l in lines[start + 1:]:
        t = l.strip()
        if t == "}":
            depth -= 1
            if depth == 0:
                return out
            continue
        if depth == 1 and t and not t.startswith("#"):
            out.append(t)
        depth += t.endswith("{")
    raise AssertionError("the global options block doesn't close")


def managed() -> dict[str, str]:
    """Each mode's Caddyfile. caddy_proxy imports tinhat.hw when called: the stub package is put back for the calls;
    the setup page's own https site (setup_site: a certificate from files, nothing managed) is left out."""
    saved = {k: v for k, v in sys.modules.items() if k == "tinhat" or k.startswith("tinhat.")}
    real_setup_site = templates.setup_site
    try:
        pkg = types.ModuleType("tinhat")
        pkg.__path__ = [str(PKG)]
        hw = types.ModuleType("tinhat.hw")
        hw.addresses = lambda: ["192.168.1.30"]
        pkg.hw = hw
        sys.modules.update({"tinhat": pkg, "tinhat.hw": hw, "tinhat.templates": templates})
        templates.setup_site = lambda *a, **k: ""
        return {
            "home network": templates.caddy_lan("maplehouse.local"),
            "from anywhere": templates.caddy_anywhere("maplehouse.tinhat.me", ACME, DIRECTORY, False),
            "own domain": templates.caddy_domain("chat.example.com", DNS, DIRECTORY, False),
            "own proxy": templates.caddy_proxy("chat.example.com", 8080, False, []),
            "own proxy, shared machine": templates.caddy_proxy("chat.example.com", 8080, True, []),
        }
    finally:
        templates.setup_site = real_setup_site
        for k in [k for k in sys.modules if k == "tinhat" or k.startswith("tinhat.")]:
            del sys.modules[k]
        sys.modules.update(saved)


class StorageCleanOff(unittest.TestCase):
    def test_every_mode_turns_the_clean_up_off_in_its_global_options(self):
        for mode, out in managed().items():
            with self.subTest(mode=mode):
                self.assertIn("storage_clean_interval off", global_options(out))

    def test_said_once_and_nowhere_else(self):
        for mode, out in managed().items():
            with self.subTest(mode=mode):
                self.assertEqual(out.count("storage_clean_interval"), 1)

    def test_a_nested_directive_does_not_count(self):
        self.assertNotIn("storage_clean_interval off",
                         global_options("{\n\tservers {\n\t\tstorage_clean_interval off\n\t}\n}\n"))
        self.assertIn("storage_clean_interval off",
                      global_options("{\n\tservers {\n\t\tprotocols h1\n\t}\n\tstorage_clean_interval off\n}\n"))

    def test_every_whole_caddyfile_template_is_covered(self):
        # every template that is a whole Caddyfile (it has the global options with the admin socket) turns the
        # clean-up off, a future mode included; only the setup page's own ones may not: they manage no certificate
        whole = {n: v for n, v in vars(templates).items()
                 if n.isupper() and isinstance(v, str) and "\tadmin unix//config/caddy-admin.sock" in v}
        self.assertTrue({"CADDY_LAN", "CADDY_ANYWHERE", "CADDY_PROXY"} <= set(whole), sorted(whole))
        for name, text in whole.items():
            with self.subTest(template=name):
                if name.startswith("CADDY_SETUP"):
                    self.assertNotIn("tls internal", text)
                    self.assertNotIn("acme_ca", text)
                    self.assertNotIn("issuer acme", text)
                else:
                    self.assertIn("\tstorage_clean_interval off\n", text)


if __name__ == "__main__":
    unittest.main()
