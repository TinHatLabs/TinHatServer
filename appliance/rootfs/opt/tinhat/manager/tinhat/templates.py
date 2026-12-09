"""Config files the manager writes at setup. Every value that matters comes from the wizard or secrets.json;
everything else is pinned to what the Tin Hat apps are tested against (compose.yaml: Synapse 1.145.0, LiveKit 1.13,
lk-jwt-service 0.4.0)."""
import base64
import json
import logging
import os
import pathlib
import re
import secrets
import string
from datetime import datetime, timezone

log = logging.getLogger("tinhat.templates")

# ---- Synapse ------------------------------------------------------------------------------------------------

HOMESERVER_YAML = """\
# Tin Hat Server — Synapse config, written by the setup wizard on {date}.
# The dashboard owns this file; hand edits may be replaced by a later update.
server_name: "{server_name}"
public_baseurl: "https://{server_name}/"
pid_file: /data/homeserver.pid
report_stats: false
signing_key_path: /data/signing.key
log_config: /data/log.config
media_store_path: /data/media_store
max_upload_size: {upload_mb}M
# New rooms are on version 11 (since 0.3.17; rooms made before keep version 10). Versions 10 and 11 have random ids, so
# the server can move to a new name with its history ("Move to your own domain", move.py); 11's redaction rules keep
# more of an event than 10's. Version 12 makes a room's id from its creator, which a move can't rename.
default_room_version: "11"

listeners:
  - port: 8008
    tls: false
    type: http
    x_forwarded: true
    bind_addresses: ["0.0.0.0"]
    resources:
      # client = the apps; openid = the one federation endpoint calls need (lk-jwt checks who you are);
      # federation only in from-anywhere mode, and then only with the servers in the allowlist below.
      - names: [{listener_names}]
        compress: true

database:
  name: psycopg2
  args:
    user: synapse
    password: "{postgres_password}"
    dbname: synapse
    host: postgres
    cp_min: 5
    cp_max: 10

registration_shared_secret: "{registration_shared_secret}"
macaroon_secret_key: "{macaroon_secret_key}"
form_secret: "{form_secret}"

# Accounts: invite codes only (Synapse registration tokens).
enable_registration: true
registration_requires_token: true
enable_registration_without_verification: false
password_config:
  enabled: true
  policy:
    enabled: true
    minimum_length: 8

# A small private server. It talks only to the Tin Hat servers its owner connected in the dashboard (connection
# codes, both owners agree); an empty list means no other server at all. No public room directory outside it.
federation_domain_whitelist: {federation_whitelist}
# Servers the owner blocked (Network → Blocked servers) are left out of the list above, and no new pictures or files
# are fetched from them.
prevent_media_downloads_from: {blocked_servers}
trusted_key_servers: []
{extra_ca}suppress_key_server_warning: true
allow_public_rooms_over_federation: false
allow_public_rooms_without_auth: false

# Tin Hat keeps its own presence; Synapse's would only cost CPU.
presence:
  enabled: false

# People on the server can find each other by name; people on this server come first in a search (the apps' people
# search, 12.1.12: someone here before a namesake on another server).
user_directory:
  enabled: true
  search_all_users: {search_all}
  prefer_local_users: true

# Profiles (display names, pictures, Tin Hat's own profile fields) only for signed-in callers: nobody on the internet
# can check which accounts exist or read them (security review 2026-10-26). Every Tin Hat app reads profiles with its
# access token. Left as Synapse has them, on purpose: limit_profile_requests_to_users_who_share_rooms (people look up
# someone before they share a room: New DM by username, the people search) and the directory search for guests
# (a let-in guest can search the directory while `directory` is on; tinhat_rules confines what they can join, and
# the owner can switch the directory off on the Features card).
require_auth_for_profile_requests: true

# Guests (the guest room's temporary accounts) stay in the Guests room; only the Tin Hat API registers guest names.
modules:
  - module: tinhat_rules.GuestRules
    config:
      dir: /tinhat-api
      # rooms whose creator is on one of these count as ours (other servers' rooms: no automatic Tin Hat power-level
      # writes from older apps, tinhat_rules.check_event_allowed): the Tin Hat servers CONNECTED by code only, never a
      # server allowed by name (a plain Matrix server; open network slice 1b, found on the federated lab pair)
      connected: {guard_connected}
      former: {former_names}
  # DM ringing: the Tin Hat API hears about call membership changes (pokes only; it reads the room itself) and asks
  # whether a room is muted for someone before a phone rings (docs/API.md "Ringing").
  - module: tinhat_calls.CallHook
    config:
      dir: /tinhat-api
  # The owner's deny-list and each person's rule for invites from other servers, with invite quotas kept in
  # /data/tinhat-network.db (docs/NETWORK-RULES.md). The list here is read at start; network-rules.json next to the
  # module is read live; a server on either is blocked.
  - module: tinhat_network.NetworkRules
    config:
      db: /data/tinhat-network.db
      blocked: {blocked_servers}
      connected: {guard_connected}
      quotas: {invite_quotas}

# New people land in the server's first room: the manager joins them (newcomers.py), not Synapse's auto_join_rooms,
# which would join the guest room's temporary accounts to #general too.

# The MatrixRTC calls and Tin Hat's features need these (what the apps are tested against).
experimental_features:
  msc3266_enabled: true
  msc4222_enabled: true
  msc4140_enabled: true
  msc4196_enabled: true

# Tin Hat's Media Party writes state every few seconds: Synapse's default 0.2/s starves it.
rc_message:
  per_second: 2
  burst_count: 50
rc_room_creation:
  per_second: 1
  burst_count: 30

# Link previews: the server fetches the page, apps never touch the third-party site. Private ranges are never
# fetched. Chosen in the setup wizard.
url_preview_enabled: {previews}
{push_gateway}url_preview_ip_range_blacklist:
  - "127.0.0.0/8"
  - "10.0.0.0/8"
  - "172.16.0.0/12"
  - "192.168.0.0/16"
  - "100.64.0.0/10"
  - "192.0.0.0/24"
  - "169.254.0.0/16"
  - "192.88.99.0/24"
  - "198.18.0.0/15"
  - "192.0.2.0/24"
  - "198.51.100.0/24"
  - "203.0.113.0/24"
  - "224.0.0.0/4"
  - "::1/128"
  - "fe80::/10"
  - "fc00::/7"
  - "2001:db8::/32"
  - "ff00::/8"
  - "fec0::/10"
url_preview_accept_language:
  - en-US
  - en
"""

LOG_CONFIG = """\
version: 1
formatters:
  precise:
    format: '%(asctime)s - %(name)s - %(lineno)d - %(levelname)s - %(request)s - %(message)s'
handlers:
  console:
    class: logging.StreamHandler
    formatter: precise
loggers:
  synapse.storage.SQL:
    level: WARNING
root:
  level: INFO
  handlers: [console]
disable_existing_loggers: false
"""


def homeserver_yaml(server_name: str, s: dict, features: dict | None = None, federation: list[str] | None = None,
                    extra_ca: list[str] | None = None, push_gateway: str = "", former: list[str] | None = None,
                    connected: list[str] | None = None, blocked: list[str] | None = None) -> str:
    """federation=None: home-network mode (no federation listener at all); a list: from-anywhere mode, federating
    only with those servers. extra_ca: the lab's roots (Pebble + lab CA), one file each, for federation.
    connected: the Tin Hat servers connected by code (a subset of `federation`): the only other servers whose rooms
    the foreign-room guard counts as ours. None = none (the strict default; servers allowed by name never count).
    blocked: the owner's deny-list (netrules.py): never on the federation list nor counted as connected, whatever the
    other lists say; their media isn't fetched and tinhat_network refuses their invites."""
    f = features or {}
    bl = {str(b).lower().rstrip(".") for b in blocked or [] if isinstance(b, str) and b.strip()}
    federation = None if federation is None else [x for x in federation if isinstance(x, str) and x.lower().rstrip(".") not in bl]
    # Synapse refuses private addresses for pushers (and federation, identity servers); the Tin Hat API's push
    # gateway listens on the box's own address on the compose network (apiconf.py), the one exception.
    gw = (f"# Web push: the Tin Hat API's gateway on this box (the only private address Synapse may talk to).\n"
          f"ip_range_whitelist:\n  - \"{push_gateway}/32\"\n") if push_gateway else ""
    names = ["client", "openid"] + (["federation"] if federation is not None else [])
    return HOMESERVER_YAML.format(
        upload_mb=int(f.get("uploadMb", 100)),
        search_all="true" if f.get("directory", True) else "false",
        previews="true" if f.get("previews", False) else "false",
        push_gateway=gw,
        date=datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        server_name=server_name,
        postgres_password=s["postgres_password"],
        registration_shared_secret=s["registration_shared_secret"],
        macaroon_secret_key=s["macaroon_secret_key"],
        form_secret=s["form_secret"],
        listener_names=", ".join(names),
        federation_whitelist=json.dumps(sorted(set(federation or []))),
        # exact names, as Synapse's allow-list matches them (astra guardfix r1: no case folding into trust)
        guard_connected=json.dumps(sorted({c for c in connected or [] if isinstance(c, str)}
                                          & {x for x in federation or [] if isinstance(x, str)})),
        former_names=json.dumps(sorted({x for x in former or [] if isinstance(x, str) and is_hostname(x)})),
        blocked_servers=json.dumps(sorted(bl)),
        invite_quotas=json.dumps(_invite_quotas(), sort_keys=True),
        extra_ca=f"federation_custom_ca_list: {json.dumps(extra_ca)}\n" if extra_ca else "",
    )


def _invite_quotas() -> dict:
    from . import limits  # imported here: the template tests load this file on its own
    return dict(limits.INVITE_QUOTAS)


def signing_key() -> str:
    """Synapse's signing key file: `ed25519 <key id> <unpadded base64 of a 32-byte seed>`."""
    key_id = "a_" + "".join(secrets.choice(string.ascii_letters) for _ in range(4))
    seed = base64.b64encode(os.urandom(32)).decode().rstrip("=")
    return f"ed25519 {key_id} {seed}\n"


# ---- Caddy --------------------------------------------------------------------------------------------------
# Caddy's admin API listens on a socket in its own config folder (root-only on the host), never on 127.0.0.1:2019: on
# someone's own machine any local program could reach a TCP port, and Tin Hat Server for Windows mirrors loopback to
# the whole PC. Only `caddy reload` inside the container (compose.caddy_reload) talks to it.

CADDY_SETUP = """\
# Tin Hat Server — not set up yet: everything on port 80 goes to the setup wizard.
{
	admin unix//config/caddy-admin.sock
	auto_https off
}

:80 {
	header -Server
	reverse_proxy 127.0.0.1:8090
}
"""

# The same with the setup page's own https (setuptls.py): a self-signed certificate on port 443 for any address, made at
# the manager's first start. On a public address (a VPS) the wizard takes the setup code and the owner's password only
# there, or over plain http from the home network (web.py _secret_ok); install.sh prints the certificate's fingerprint.
SETUP_TLS_SITE = """
# The setup page's own https (self-signed until the server has its own certificate; install.sh printed its fingerprint)
https:// {
	tls /data/tinhat-setup/cert.pem /data/tinhat-setup/key.pem
	header -Server
	reverse_proxy 127.0.0.1:8090
}
"""
CADDY_SETUP_TLS = CADDY_SETUP + SETUP_TLS_SITE

# Before setup on a machine where another web server has 80 and 443 (install.sh --behind-proxy): the setup wizard on
# port 8080 instead.
CADDY_SETUP_PROXY_ONLY = """\
# Tin Hat Server — not set up yet: port 8080 goes to the setup wizard (ports 80 and 443 belong to this machine's own
# web server).
{
	admin unix//config/caddy-admin.sock
	auto_https off
}

:8080 {
	header -Server
	reverse_proxy 127.0.0.1:8090
}
"""

# The headers every site of a set-up server sends (security review 2026-10-26, M3). `header ?Field value` sets a header
# only when the response doesn't carry one already, and is applied as the response is written (Caddy defers `?` and
# `-`), so a response with a policy of its own keeps it: the dashboard's pages (web.py _page: frame-ancestors 'none'),
# the web app's own files once its bundle declares its CSP (web_app_csp below: frame-ancestors 'none'), the API's
# clips, uploads, GIF bytes, Memories files and game art (sandboxed), Synapse's media. One `?` per header directive:
# Caddy puts the `?` fields of one block under a single condition (all of them absent). Every other response may be
# framed only by this same origin (X-Frame-Options SAMEORIGIN + frame-ancestors 'self'), a safe default: nothing in
# Tin Hat frames the app (the guest door page /call/ is opened as a page of its own), and no other site can put the
# app or the dashboard in a frame.
# Strict-Transport-Security is not in here on purpose: it goes only on sites with a publicly trusted certificate
# (CADDY_ANYWHERE and its former names), never on a home-network name (the server's own CA) or behind the owner's
# reverse proxy (see CADDY_PROXY).
HEADERS_SNIPPET = """\
# Every route to Synapse imports this first. Synapse takes no multipart/form-data, and 1.145 refused it only when
# spelled in lower case (GHSA-6wjm-9p2x-gvpm: any other spelling is buffered in memory before auth). The image has
# upstream's fix too; this refuses every spelling here, before Synapse sees the request. header_regexp tests each
# Content-Type header the request carries.
(tinhat_no_multipart) {
	@tinhat_multipart header_regexp Content-Type (?i)multipart/form-data
	respond @tinhat_multipart 415
}
(tinhat_headers) {
	header {
		-Server
		Referrer-Policy no-referrer
		X-Content-Type-Options nosniff
	}
	header ?X-Frame-Options SAMEORIGIN
	header ?Content-Security-Policy "frame-ancestors 'self'"
}
"""
HSTS = '\theader Strict-Transport-Security "max-age=31536000"\n'

# Tin Hat Web's Content-Security-Policy comes WITH the web bundle it fits. Older bundles (web release/12.0.2 and before)
# need an inline boot script, a blob: worklet and the YouTube IFrame API script, which the policy blocks, so the header
# must never go out with one of them: the web build of a CSP-ready bundle writes csp-ready.json at its root
# ({"csp": 1, "policy": "<the policy>"}, /opt/tinhat/web/csp-ready.json on the box), and the Caddyfile is written from
# THAT file every time (setup, after every update, every settings change). No file, or one that doesn't check out = no
# app CSP (the frame-ancestors default above still applies), logged. The policy goes only on the web app's own files
# (the `handle { root * /srv/web … }` block of every mode: the app, /assets/*, sw.js, push-sw.js, the guest door page
# /call/): /admin keeps the manager's own stricter one, /_matrix Synapse's, the API its own. It replaces the
# frame-ancestors default there, so it must say frame-ancestors itself.
CSP_READY = "csp-ready.json"
_CSP_OK = re.compile(r"[\x20-\x7e]{1,4096}")


def csp_problem(csp: str) -> str | None:
    """Why `csp` can't go into the Caddyfile as one quoted word (or would let other sites frame the app), or None."""
    if not isinstance(csp, str) or not _CSP_OK.fullmatch(csp) or any(c in csp for c in '"\\{}`'):
        return "it has characters the Caddyfile can't take (one line of printable ASCII, no quotes, backslashes or braces)"
    # (round 3 security review, ACCWEB-5) the app may be framed by nobody or by itself only: every frame-ancestors
    # directive must be exactly 'none' or 'self' (a browser obeys the first; none may say more), and there must be one
    if "," in csp:  # a comma starts a second policy in the same header: one policy only
        return "it holds more than one policy (a comma)"
    fa = [d.split() for d in csp.split(";") if d.split()[:1] and d.split()[0].lower() == "frame-ancestors"]
    if not fa:
        return "it doesn't say frame-ancestors"
    if any(len(d) != 2 or d[1].lower() not in ("'none'", "'self'") for d in fa):
        return "its frame-ancestors lets other sites frame the app (only 'none' or 'self')"
    return None


def web_app_csp(web_dir=None) -> str:
    """The policy the bundled web app declares (csp-ready.json in `web_dir`, default config.WEB_DIR), or "" (none)."""
    if web_dir is None:
        try:
            from . import config
            web_dir = getattr(config, "WEB_DIR", None)
        except ImportError:
            web_dir = None
        if web_dir is None:
            return ""
    f = pathlib.Path(web_dir) / CSP_READY
    try:
        with open(f, "rb") as fh:
            raw = fh.read(16385)
    except FileNotFoundError:
        return ""  # an older bundle: no app CSP
    except OSError as e:
        log.warning("%s unreadable (%s): no Content-Security-Policy for the web app", f, e)
        return ""
    why = None
    try:
        doc = json.loads(raw.decode("utf-8")) if len(raw) <= 16384 else None
    except (UnicodeDecodeError, ValueError):
        doc, why = None, "not JSON"
    if doc is None and why is None:
        why = "too big"
    policy = None
    if isinstance(doc, dict) and type(doc.get("csp")) is int and doc["csp"] == 1 and isinstance(doc.get("policy"), str):
        policy = doc["policy"]
        why = csp_problem(policy)
    elif why is None:
        why = 'not {"csp": 1, "policy": "…"}'
    if why is not None:
        log.warning("%s: %s; no Content-Security-Policy for the web app", f, why)
        return ""
    return policy


def web_csp_line(csp: str | None = None) -> str:
    """The web app block's CSP line: the bundle's policy (web_app_csp) unless `csp` is given; "" when there is none or
    it doesn't check out (logged, never written)."""
    csp = web_app_csp() if csp is None else csp
    if not csp:
        return ""
    if (why := csp_problem(csp)) is not None:
        log.warning("web app Content-Security-Policy refused: %s", why)
        return ""
    return f'\t\theader Content-Security-Policy "{csp}"\n'


# Tin Hat Web's own files (/srv/web = /opt/tinhat/web), the last handle of every mode's site (web_app_block).
#  - /assets/* are the build's hashed files: kept for a year (immutable). One that isn't there is a plain 404 that no
#    cache keeps (no-store), never the app's index.html: a tab still on an older build that asks for one of its parts
#    after an update would otherwise get HTML cached for a year under that part's name.
#  - everything else is the app (index.html for its routes, sw.js, the guest door page …), always revalidated. A
#    folder's address (/, /call/) resolves to its index.html (try_files: Caddy's file matcher passes over the
#    folder itself), so it gets the pre-compressed page too.
#  - WEB_FILES: a browser that takes brotli gets the build's pre-compressed FILE.br (build/precompress.py) instead of
#    FILE compressed on the fly, with FILE's own Content-Type; one that takes zstd but not brotli gets FILE.zst when
#    the build has one. Caddy 2.10.2's own `file_server { precompressed }` answers those with 206 Partial Content
#    (caddyserver/caddy#7250, fixed after 2.10.2; service workers and caches refuse 206), so the choice is made here:
#    the side file is served as an ordinary file (200, its own ETag; encode leaves an encoded response alone).
#    A side file that is missing just means FILE (the build only makes one where it is smaller).
WEB_TYPES = (("js", "text/javascript; charset=utf-8"), ("mjs", "text/javascript; charset=utf-8"),
             ("css", "text/css; charset=utf-8"), ("html", "text/html; charset=utf-8"), ("wasm", "application/wasm"),
             ("svg", "image/svg+xml"), ("json", "application/json"))


def _accepts(enc: str) -> str:
    """Accept-Encoding names `enc` with a q-value that isn't 0 (RFC 9110 12.5.3): "br", "gzip, br", "br;q=0.5"; not "br;q=0"."""
    return rf"(?i)(^|,)\s*{enc}\s*(;\s*q\s*=\s*(1(\.0*)?|0?\.\d*[1-9]\d*))?\s*(,|$)"


def _web_files() -> str:
    exts = " ".join(f"*.{e}" for e, _ in WEB_TYPES)
    types = "".join(f'\t~\\.{e}$ "{t}"\n' for e, t in WEB_TYPES)
    out = ["# the build's pre-compressed copy of the file when the browser takes it (WEB_FILES above); handles are\n",
           "# matched after the rewrites above, on the file that is actually served\n",
           f"map {{path}} {{tinhat_web_type}} {{\n{types}}}\n"]
    for side, enc in (("br", "br"), ("zst", "zstd")):
        out.append(f"@tinhat_web_{side} {{\n\tpath {exts}\n\theader_regexp tinhat_ae_{side} Accept-Encoding {_accepts(enc)}\n"
                   f"\tfile {{path}}.{side}\n}}\n"
                   f"handle @tinhat_web_{side} {{\n{PAGE}"
                   f"\theader Content-Type {{tinhat_web_type}}\n"
                   f"\theader Content-Encoding {enc}\n"
                   # the whole encoded file, always: a range of it (a multipart one would be framed unencoded under
                   # this Content-Encoding) isn't worth getting right for files a browser loads whole
                   f"\trequest_header -Range\n\trequest_header -If-Range\n"
                   f"\trewrite * {{path}}.{side}\n"
                   f"\tfile_server\n}}\n")
    out.append(f"handle {{\n{PAGE}\tfile_server\n}}\n")
    return "".join(out)


#: a page the app hands out (index.html for any of its routes, the door page) is revalidated every time: matched here,
#: on the file actually served (after try_files), not on the address asked for
PAGE = "\t@tinhat_web_page path *.html\n\theader @tinhat_web_page Cache-Control no-cache\n"


WEB_FILES = _web_files()

WEB_APP = """\
	handle {
		root * /srv/web
{csp}		handle /assets/* {
			# a file that is there; never a folder (/assets/ itself is no file of the build)
			@tinhat_web_here {
				file
				not path */
			}
			@tinhat_web_gone {
				not {
					file
					not path */
				}
			}
			header @tinhat_web_here Cache-Control "public, max-age=31536000, immutable"
			header @tinhat_web_gone Cache-Control no-store
			handle @tinhat_web_gone {
				respond "Not found" 404
			}
{files3}		}
		handle {
			@fresh path / /index.html /sw.js /push-sw.js /version.json /manifest.webmanifest /call/ /call/* /guest /guest/*
			header @fresh Cache-Control "no-cache"
			# Old guest links (the call-only scheme removed in 0.3.1: /call/legacy.html?room=…, /?join=…, /guest/…) get
			# the door page, which says what happened instead of the web app guessing at an unknown address
			# (docs/GUESTS.md).
			@oldguest {
				path /call/legacy.html /guest /guest/*
			}
			@oldjoin {
				path / /index.html
				query join=*
			}
			rewrite @oldguest /call/index.html
			rewrite @oldjoin /call/index.html
			try_files {path} {path}index.html /index.html
{files3}		}
	}
"""


def _indent(text: str, tabs: int) -> str:
    return "".join("\t" * tabs + line if line.strip() else line for line in text.splitlines(keepends=True))


def web_app_block(csp: str | None = None) -> str:
    """The web app's handle (WEB_APP) for a site, with the bundle's CSP line (web_csp_line)."""
    return WEB_APP.replace("{csp}", web_csp_line(csp)).replace("{files3}", _indent(WEB_FILES, 3))


# Who may open the dashboard (access.py; the owner's choice at setup or in Network → Who can open the dashboard): on a
# server friends reach from outside, every route to /admin starts with this. "Anywhere" (the default) writes nothing;
# otherwise any caller outside the home network and the named addresses gets a 403 before the manager sees the request.
# client_ip is the caller as Caddy worked it out: the connecting address, the relay's PROXY-protocol address, or behind
# the owner's reverse proxy the visitor its trusted proxies name. The manager checks the same again (web.py).
#: an X-Forwarded-For made of addresses only, as Caddy itself reads them (review S4; Caddy 2.10 server.go
#: trustedRealClientIP): the header's entries are split at commas, each is net.SplitHostPort'ed BEFORE any trimming,
#: then trimmed and parsed with netip.ParseAddr; an entry that doesn't parse is skipped, and when none parses client_ip
#: is the proxy's own (home) address, which the gate would let in. So every entry must be one Caddy parses: an IPv4
#: address (optionally :port) or an IPv6 address, spaces around either allowed, or `[IPv6]:port` right after the comma
#: (a leading space breaks SplitHostPort, a `[IPv6]` without a port isn't an address). Zone ids and tabs are refused
#: (Caddy would take them; no real proxy sends them). RE2 syntax (Go regexp: no lookarounds), no backtick (the
#: Caddyfile string's quote). test_xff_strict.py checks it against a model of Caddy's parse.
_XFF_OCTET = "(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])"
_XFF_V4 = rf"{_XFF_OCTET}(?:\.{_XFF_OCTET}){{3}}"
_XFF_H = "[0-9A-Fa-f]{1,4}"
_XFF_V6 = "(?:" + "|".join([
    rf"(?:{_XFF_H}:){{7}}{_XFF_H}",
    rf"(?:{_XFF_H}:){{1,7}}:",
    rf"(?:{_XFF_H}:){{1,6}}:{_XFF_H}",
    rf"(?:{_XFF_H}:){{1,5}}(?::{_XFF_H}){{1,2}}",
    rf"(?:{_XFF_H}:){{1,4}}(?::{_XFF_H}){{1,3}}",
    rf"(?:{_XFF_H}:){{1,3}}(?::{_XFF_H}){{1,4}}",
    rf"(?:{_XFF_H}:){{1,2}}(?::{_XFF_H}){{1,5}}",
    rf"{_XFF_H}:(?::{_XFF_H}){{1,6}}",
    rf":(?:(?::{_XFF_H}){{1,7}}|:)",
    # a dotted IPv4 tail (the last 32 bits): 6 groups before it, or `::` with at most 5 groups around it
    rf"(?:{_XFF_H}:){{6}}{_XFF_V4}",
    rf"::(?:{_XFF_H}:){{0,5}}{_XFF_V4}",
    *[rf"(?:{_XFF_H}:){{{n}}}:(?:{_XFF_H}:){{0,{5 - n}}}{_XFF_V4}" for n in range(1, 5)],
    rf"(?:{_XFF_H}:){{5}}:{_XFF_V4}",
]) + ")"
_XFF_ENTRY = rf"(?: *{_XFF_V4}(?::[0-9]{{1,5}})? *| *{_XFF_V6} *|\[{_XFF_V6}\]:[0-9]{{1,5}} *)"
XFF_PATTERN = rf"^{_XFF_ENTRY}(?:,{_XFF_ENTRY})*$"
XFF_ADDRESSES = f"`{XFF_PATTERN}`"


def admin_gate(st: dict | None = None, own_nets=None, proxy: bool = False) -> str:
    try:
        from . import access, hw, state
        st = state.load_state() if st is None else st
        nets = hw.ipv6_nets() if own_nets is None else own_nets
    except (ImportError, AttributeError):  # only the template tests' stubbed package (the manager checks again anyway)
        log.warning("no dashboard access gate: the manager's modules aren't all there")
        return ""
    ranges = access.caddy_ranges(st, nets)
    if ranges is None:
        return ""
    # right after `handle @admin {` on its line (so the line after it is still the manager's reverse_proxy, where
    # limit_manager finds it): a newline first, none after
    # /admin/name-check stays open (access.GATE_OPEN): a restored copy elsewhere tells this one to stand down there
    out = (f"\n\t\t@tinhat_admin_away {{"
           f"\n\t\t\tnot client_ip {ranges}"
           f"\n\t\t\tnot path {' '.join(access.GATE_OPEN)}"
           f"\n\t\t}}"
           f"\n\t\trespond @tinhat_admin_away \"{access.REFUSED}\" 403")
    if proxy:
        # behind the owner's proxy, a request without X-Forwarded-For has the proxy's own (home) address as its
        # client_ip: a proxy that doesn't say who the visitor is would let everyone in (Astra on be9372e). Refused,
        # except from this machine's own loopback (its services, an SSH tunnel to the box's own https).
        # Present isn't enough: "unknown" or garbage also leaves Caddy with the proxy's address (follow-up review #1),
        # so the header must be addresses only; and only the box's own https on loopback (an SSH tunnel) goes without
        # one, never the proxy port (a proxy on this same machine connects over loopback too).
        out += (f"\n\t\t@tinhat_admin_unnamed {{"
                f"\n\t\t\tnot header_regexp X-Forwarded-For {XFF_ADDRESSES}"
                f"\n\t\t\tnot {{"
                f"\n\t\t\t\tremote_ip 127.0.0.0/8 ::1"
                f"\n\t\t\t\tprotocol https"
                f"\n\t\t\t}}"
                f"\n\t\t\tnot path {' '.join(access.GATE_OPEN)}"
                f"\n\t\t}}"
                f"\n\t\trespond @tinhat_admin_unnamed \"{access.REFUSED_UNNAMED}\" 403")
    return out


# STORAGE_CLEAN_NOTE (0.3.22): every Caddyfile that manages a certificate turns Caddy's storage
# clean-up off. Caddy 2.10.2 runs the clean-up as soon as it starts when the last one is more than a day old, and it
# deletes a stored certificate that expired more than 14 days ago, in parallel with the renewal of that same
# certificate. On a box that was switched off long enough (home-network mode: the 12-hour certificate, so a bit over
# two weeks; Let's Encrypt: 44-104 days) the clean-up usually deletes the files while the renewal is about to read
# them; the renewal then fails ("...key: no such file or directory") and keeps failing until Caddy restarts, and the
# box serves its expired certificate: every app, the dashboard and calls refuse the server. Without the clean-up the
# renewal finds its files and the box comes up with a fresh certificate. Nothing else needs the clean-up here: a box
# has a handful of names and each renewal replaces its own files. Proven on the lab VM: see lab/certrace/.

# One origin serves the web app, the homeserver, calls and the dashboard (the Tin Hat Web self-host build
# requires that: its homeserver is its own origin). Port 80 stays plain HTTP on purpose in home-network mode:
# it is where a new device downloads the server's certificate before it can trust https.
CADDY_LAN = """\
# Tin Hat Server — home-network mode for {server_name}, written by the setup wizard on {date}.
{{
	admin unix//config/caddy-admin.sock
	auto_https disable_redirects
	skip_install_trust
	# never delete stored certificates at start-up (STORAGE_CLEAN_NOTE in templates.py)
	storage_clean_interval off
	pki {{
		ca local {{
			name "Tin Hat server {server_name}"
			root_cn "Tin Hat server {server_name}"
			intermediate_cn "Tin Hat server {server_name} (intermediate)"
		}}
	}}
}}

{headers_snippet}
https://{server_name} {{
	tls internal
	encode zstd gzip
	import tinhat_headers

	handle /.well-known/matrix/* {{
		root * /srv/wk
		header Access-Control-Allow-Origin *
		header Content-Type application/json
		header Cache-Control "no-cache"
		file_server
	}}
{app_links}	handle /_matrix/* {{
		import tinhat_no_multipart
		reverse_proxy 127.0.0.1:8008
	}}
	handle /_synapse/client/* {{
		import tinhat_no_multipart
		reverse_proxy 127.0.0.1:8008
	}}
	# Call sign-ins go to the Tin Hat API first (calltoken.mjs): it asks lk-jwt for a token only when the caller is in
	# that room. Only lk-jwt's health check goes to it directly. Older Element Call versions post the sign-in to the
	# focus URL itself (no /sfu/get after it).
	handle /livekit/jwt/healthz {{
		rewrite * /healthz
		reverse_proxy 127.0.0.1:8070
	}}
	handle /livekit/jwt {{
		rewrite * /calltoken/sfu/get
		request_body {{
			max_size 64KB
		}}
		reverse_proxy 127.0.0.1:3001 {{
			header_up X-Forwarded-For {{client_ip}}
		}}
	}}
	handle_path /livekit/jwt/* {{
		rewrite * /calltoken{{path}}
		request_body {{
			max_size 64KB
		}}
		reverse_proxy 127.0.0.1:3001 {{
			header_up X-Forwarded-For {{client_ip}}
		}}
	}}
	handle_path /livekit/sfu* {{
		reverse_proxy 127.0.0.1:7880
	}}
	@admin path /admin /admin/*
	handle @admin {{
		reverse_proxy 127.0.0.1:8090
	}}
	# The Tin Hat API (/api, as on the Tin Hat hub). Only invite codes live on the box so far.
{api_routes}{web_app}}}

:80 {{
	import tinhat_headers
	handle /_matrix/* {{
		redir https://{server_name}{{uri}} 308
	}}
	handle {{
		reverse_proxy 127.0.0.1:8090
	}}
}}
"""


# The phone apps' link files (docs/DEEPLINKS.md), next to the Matrix well-known in every mode: which of this server's
# links the Tin Hat apps may open (iOS Universal Links, Android App Links). Static files written by
# install.write_app_links (refresh_configs, so every update rewrites them); no sign-in, plain JSON, no redirect (Apple's
# and Google's fetchers don't follow one).
APP_LINKS_ROUTE = """\
	@applinks path /.well-known/apple-app-site-association /.well-known/assetlinks.json
	handle @applinks {
		root * /srv/wk
		header Content-Type application/json
		header Cache-Control "public, max-age=3600"
		file_server
	}
"""


# From-anywhere mode: a real certificate from Let's Encrypt (Pebble in the lab) through DNS-01, which the Tin Hat names
# service answers for this box only (acme-dns protocol; Caddy's stock `acmedns` module). Nothing needs port 80 open
# on the router, and the certificate works before the ports are. HTTP/3 stays off: UDP 443 isn't forwarded.
CADDY_ANYWHERE = """\
# Tin Hat Server — from-anywhere mode for {server_name}, written by the setup wizard on {date}.
{{
	admin unix//config/caddy-admin.sock
	acme_ca {acme_directory}
	# never delete stored certificates at start-up (STORAGE_CLEAN_NOTE in templates.py)
	storage_clean_interval off
{acme_ca_root}{relay_servers}	servers {{
		protocols h1 h2
	}}
}}

{headers_snippet}
https://{server_name} {{
	tls {{
{tls_dns}		propagation_timeout 3m
	}}
	encode zstd gzip
	import tinhat_headers
{hsts}
	handle /.well-known/tinhat/* {{
		reverse_proxy 127.0.0.1:8090
	}}
	# Connections between Tin Hat servers (federation by consent): the request / confirm handshake.
	handle /_tinhat/* {{
		reverse_proxy 127.0.0.1:8090
	}}
	handle /.well-known/matrix/* {{
		root * /srv/wk
		header Access-Control-Allow-Origin *
		header Content-Type application/json
		header Cache-Control "no-cache"
		file_server
	}}
{app_links}	handle /_matrix/* {{
		import tinhat_no_multipart
		reverse_proxy 127.0.0.1:8008
	}}
	handle /_synapse/client/* {{
		import tinhat_no_multipart
		reverse_proxy 127.0.0.1:8008
	}}
	# Call sign-ins go to the Tin Hat API first (calltoken.mjs): it asks lk-jwt for a token only when the caller is in
	# that room. Only lk-jwt's health check goes to it directly. Older Element Call versions post the sign-in to the
	# focus URL itself (no /sfu/get after it).
	handle /livekit/jwt/healthz {{
		rewrite * /healthz
		reverse_proxy 127.0.0.1:8070
	}}
	handle /livekit/jwt {{
		rewrite * /calltoken/sfu/get
		request_body {{
			max_size 64KB
		}}
		reverse_proxy 127.0.0.1:3001 {{
			header_up X-Forwarded-For {{client_ip}}
		}}
	}}
	handle_path /livekit/jwt/* {{
		rewrite * /calltoken{{path}}
		request_body {{
			max_size 64KB
		}}
		reverse_proxy 127.0.0.1:3001 {{
			header_up X-Forwarded-For {{client_ip}}
		}}
	}}
	handle_path /livekit/sfu* {{
		reverse_proxy 127.0.0.1:7880
	}}
	@admin path /admin /admin/*
	handle @admin {{{admin_gate}
		reverse_proxy 127.0.0.1:8090
	}}
{api_routes}{web_app}}}

# Port 80 sends people to https: someone who types just the server's name into a browser that starts with http://
# (the router sends port 80 here when it can), or the server's address on the home network. The one exception: the
# browser that did the setup, on the home network over http, keeps asking the setup how it's going while the web
# server switches to these settings, and checks from outside from its last page (/admin/setup/*, which needs that
# setup session and closes a few hours after setup), and from any address only the setup's read-only progress
# (GET /admin/setup/status: a VPS owner's browser is a public address). Nothing else on port 80 reaches the manager.
:80 {{
	import tinhat_headers
	@setup {{
		remote_ip private_ranges
		path /admin/setup/*
	}}
	handle @setup {{
		reverse_proxy 127.0.0.1:8090
	}}
	# (assembly-038) the setup page's progress from an outside address (a VPS owner's browser is a public one): read-only,
	# marked so the manager answers only phase, name and steps; every other /admin/setup/* stays home-only. "not
	# remote_ip" keeps home out of it: Caddy orders these handle blocks itself, it doesn't take them as written
	@setupstatus {{
		method GET
		path /admin/setup/status
		not remote_ip private_ranges
	}}
	handle @setupstatus {{
		reverse_proxy 127.0.0.1:8090 {{
			header_up X-Tinhat-Plain-Outside 1
		}}
	}}
	handle {{
		redir https://{server_name}{{uri}} 308
	}}
}}
{setup_site}"""


# Behind the owner's own reverse proxy: their proxy has 443 and the certificate for the domain, and sends everything to
# this box's port {port} over the home network (only home-network addresses may connect there: the box may have a
# public IPv6 address). The box still answers its own name on its loopback addresses with a certificate of its own CA,
# for its own services (lk-jwt checks sign-ins through https://<name>, which resolves to 127.0.1.1 here) and the
# updater's health check. Calls (TCP 7881, UDP 7882) never go through the proxy.
# Who counts as "the proxy" ({trusted}): the address(es) the owner named in the dashboard (Network → Your reverse proxy;
# state domain.proxies), else every home-network address as before. Named, nobody else on the home network may connect
# to this port or write the caller's address (X-Forwarded-For) the manager's and the API's limits count. Who may
# connect ({admitted}) is {trusted} plus this machine's loopback: the updater's health check and setup's self-check
# connect from there, but what loopback writes into X-Forwarded-For is not believed unless 127.0.0.1 is named.
# No Strict-Transport-Security here: the owner's proxy terminates HTTPS and owns the name's HSTS policy (max-age,
# includeSubDomains, preload); this box only speaks plain HTTP to it and can't know that every path of the name is
# HTTPS-only.
CADDY_PROXY = """\
# Tin Hat Server — behind your own reverse proxy, for {server_name}, written by the setup wizard on {date}.
{{
	admin unix//config/caddy-admin.sock
	auto_https disable_redirects
	skip_install_trust
	# never delete stored certificates at start-up (STORAGE_CLEAN_NOTE in templates.py)
	storage_clean_interval off
	servers {{
		protocols h1 h2
		# Your proxy: the address(es) you named in the dashboard (else any home-network address), or this same
		# machine's own addresses. Strict: the caller is the first address from the right that isn't one of these,
		# so nothing a browser writes into X-Forwarded-For itself counts. With none named, a caller at home is one
		# of these too, so it shows as your proxy's address: name your proxy (the dashboard offers it).
		trusted_proxies static {trusted}{own_ips}
		trusted_proxies_strict
	}}
	pki {{
		ca local {{
			name "Tin Hat server {server_name} (internal)"
			root_cn "Tin Hat server {server_name} (internal)"
			intermediate_cn "Tin Hat server {server_name} (internal, intermediate)"
		}}
	}}
}}

{headers_snippet}
(tinhat_routes) {{
	handle /.well-known/tinhat/* {{
		reverse_proxy 127.0.0.1:8090 {{
			header_up X-Forwarded-For {{client_ip}}
		}}
	}}
	handle /_tinhat/* {{
		reverse_proxy 127.0.0.1:8090 {{
			header_up X-Forwarded-For {{client_ip}}
		}}
	}}
	handle /.well-known/matrix/* {{
		root * /srv/wk
		header Access-Control-Allow-Origin *
		header Content-Type application/json
		header Cache-Control "no-cache"
		file_server
	}}
{app_links}	# Synapse reads the first address in X-Forwarded-For: give it (and the manager) only the caller, as worked out
	# above, so both count the same address.
	handle /_matrix/* {{
		import tinhat_no_multipart
		reverse_proxy 127.0.0.1:8008 {{
			header_up X-Forwarded-For {{client_ip}}
		}}
	}}
	handle /_synapse/client/* {{
		import tinhat_no_multipart
		reverse_proxy 127.0.0.1:8008 {{
			header_up X-Forwarded-For {{client_ip}}
		}}
	}}
	# Call sign-ins go to the Tin Hat API first (calltoken.mjs): it asks lk-jwt for a token only when the caller is in
	# that room. Only lk-jwt's health check goes to it directly. Older Element Call versions post the sign-in to the
	# focus URL itself (no /sfu/get after it).
	handle /livekit/jwt/healthz {{
		rewrite * /healthz
		reverse_proxy 127.0.0.1:8070
	}}
	handle /livekit/jwt {{
		rewrite * /calltoken/sfu/get
		request_body {{
			max_size 64KB
		}}
		reverse_proxy 127.0.0.1:3001 {{
			header_up X-Forwarded-For {{client_ip}}
		}}
	}}
	handle_path /livekit/jwt/* {{
		rewrite * /calltoken{{path}}
		request_body {{
			max_size 64KB
		}}
		reverse_proxy 127.0.0.1:3001 {{
			header_up X-Forwarded-For {{client_ip}}
		}}
	}}
	handle_path /livekit/sfu* {{
		reverse_proxy 127.0.0.1:7880
	}}
	@admin path /admin /admin/*
	handle @admin {{{admin_gate}
		reverse_proxy 127.0.0.1:8090 {{
			header_up X-Forwarded-For {{client_ip}}
			# the address that connected to this port (the owner's proxy): the dashboard shows it, and won't save a
			# proxy list that leaves it out
			header_up X-Tinhat-Peer {{remote_host}}
			# the X-Forwarded-For this request ARRIVED with (empty from a browser that connects straight to this port):
			# came through a proxy or not (owndomain.home_collapse). Set here, so nothing a caller sends counts.
			header_up X-Tinhat-Via {{http.request.header.X-Forwarded-For}}
			header_up X-Tinhat-Via-Proto {{http.request.header.X-Forwarded-Proto}}
		}}
	}}
{api_routes}{web_app}}}

# Your reverse proxy sends https://{server_name} here.
http://:{port} {{
	encode zstd gzip
	import tinhat_headers
	@home remote_ip {admitted}{own_ips}
	handle @home {{
		# A move to a new address behind your proxy (move.py): its one-off check answers on this port only, from a
		# file the web server serves itself (only while the check runs; never cached).
		handle /_tinhat/move-check {{
			header Cache-Control no-store
			root * /srv/wk/move-check
			rewrite * /{{http.request.host}}
			file_server
		}}
		import tinhat_routes
	}}
	handle {{
		respond "Only your reverse proxy connects here." 403
	}}
}}

{own_sites}"""

# The box's own HTTPS for its own services, and the home network's welcome page; left out when another web server on
# the machine has ports 80 and 443 (then the box reaches its own name through that proxy).
CADDY_PROXY_OWN_SITES = """
# This box's own services reach https://{server_name} here.
https://{server_name} {{
	bind 127.0.0.1 127.0.1.1 127.0.1.2
	tls internal
	import tinhat_headers
	import tinhat_routes
}}

# Port 80 is for the home network: the welcome page.
:80 {{
	import tinhat_headers
	handle /_matrix/* {{
		redir https://{server_name}{{uri}} 308
	}}
	handle {{
		reverse_proxy 127.0.0.1:8090
	}}
}}
"""


def caddy_proxy(server_name: str, port: int, shared: bool = False, proxies: list[str] | None = None) -> str:
    """shared: another web server on this machine has ports 80 and 443 (config.proxy_only). proxies: the owner's
    reverse proxy address(es) (owndomain.parse_proxies; None/empty = every home-network address, as before)."""
    own = "" if shared else CADDY_PROXY_OWN_SITES.format(server_name=server_name)
    if not shared:  # the setup page's own https while the install runs (an owner who set up from outside keeps it)
        from . import hw
        own += setup_site(server_name, own_addresses=True)
    # A proxy on this same machine connects from the machine's own addresses: on a rented server that's a public one.
    from . import hw
    own_ips = "".join(f" {a}/32" for a in hw.addresses() if ":" not in a)
    return CADDY_PROXY.format(server_name=server_name, port=port, own_sites=own, app_links=APP_LINKS_ROUTE, own_ips=own_ips, api_routes=CADDY_API,
                              trusted=proxy_words(proxies), admitted=admit_words(proxies), headers_snippet=HEADERS_SNIPPET,
                              web_app=web_app_block(), admin_gate=admin_gate(proxy=True),
                              date=datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"))


_PROXY_WORD = re.compile(r"[0-9A-Fa-f.:]{2,39}(?:/[0-9]{1,3})?")
# This machine's own loopback always reaches the proxy port, named proxy or not: the updater's health check
# (updater.py: http://127.0.0.1:8080/_matrix/client/versions) and setup's self-check (install.secure_proxy) come from
# there, and hw.addresses() leaves loopback out. Without it, naming a proxy made every later update fail its check and
# roll back (review of 116d103, #1). private_ranges already includes both. Connecting is all it gets: loopback is not a
# trusted proxy unless it is named (second review, #5), so what it writes into X-Forwarded-For isn't believed.
LOOPBACK = ("127.0.0.0/8", "::1/128")


def _proxy_list(proxies: list[str] | None) -> list[str]:
    """The configured addresses, each re-checked here (only address characters reach the Caddyfile, whatever state.json
    holds)."""
    return [p for p in (proxies or []) if isinstance(p, str) and _PROXY_WORD.fullmatch(p)]


def proxy_words(proxies: list[str] | None) -> str:
    """trusted_proxies (whose X-Forwarded-For counts): exactly the configured addresses, or private_ranges when none
    are named. CADDY_PROXY adds this machine's own IPv4 addresses ({own_ips})."""
    words = _proxy_list(proxies)
    return " ".join(words) if words else "private_ranges"


def admit_words(proxies: list[str] | None) -> str:
    """@home remote_ip (who may connect to the proxy port): the configured addresses plus this machine's loopback, or
    private_ranges when none are named. CADDY_PROXY adds this machine's own IPv4 addresses ({own_ips})."""
    words = _proxy_list(proxies)
    return " ".join(words + [w for w in LOOPBACK if w not in words]) if words else "private_ranges"


# Through the Tin Hat relay (relay.py): HTTPS arrives from the relay's tunnel address with a PROXY v2 header carrying the
# friend's real address. Only that one address may send the header; everyone else (home devices, connecting directly)
# is never asked for one.
CADDY_RELAY_SERVERS = """\tservers :443 {{
\t\tlistener_wrappers {{
\t\t\tproxy_protocol {{
\t\t\t\ttimeout 5s
\t\t\t\tallow {proxy_from}/32
\t\t\t\tfallback_policy skip
\t\t\t}}
\t\t\ttls
\t\t}}
\t\tprotocols h1 h2
\t}}
"""


_ACME_WORD = re.compile(r"[A-Za-z0-9._~+/=-]{1,200}")
_HOSTNAME = re.compile(r"(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}")
_ACME_URL = re.compile(r"https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~/-]*)?")


def acmedns_tls(acme: dict) -> str:
    """The `tls` block's DNS lines for a tinhat.me name: DNS-01 through the Tin Hat names service (acme-dns style).
    The names service's values go into the Caddyfile as bare words: only what they're made of (ids, the name, an
    https URL), nothing that means something to Caddy."""
    if not (_ACME_URL.fullmatch(str(acme.get("server_url", ""))) and
            all(_ACME_WORD.fullmatch(str(acme.get(k, ""))) for k in ("username", "password", "subdomain"))):
        raise ValueError("the names service's certificate settings have characters the Caddyfile can't take")
    return (f"\t\tdns acmedns {{\n\t\t\tusername {acme['username']}\n\t\t\tpassword {acme['password']}\n"
            f"\t\t\tsubdomain {acme['subdomain']}\n\t\t\tserver_url {acme['server_url']}\n\t\t}}\n")


# While the install runs (the server isn't ready yet), a public mode's Caddyfile keeps the setup page's own https
# (setuptls.py) for any address that isn't the server's name, so the wizard a VPS owner opened at https://<address>/
# keeps its page through the "secure" step to the end (it then moves to https://<name>/). Only the wizard's paths;
# anything else goes to the server's name. Gone from the first Caddyfile written after setup.
PUBLIC_SETUP_SITE = """
# The setup page's own https while the install runs (setuptls.py); gone once the server is set up.
https:// {{
{bind}	tls /data/tinhat-setup/cert.pem /data/tinhat-setup/key.pem
	import tinhat_headers
	@setup path / /admin/ui/* /admin/setup/*
	handle @setup {{
		reverse_proxy 127.0.0.1:8090
	}}
	handle {{
		redir https://{server_name}{{uri}} 308
	}}
}}
"""


def setup_site(server_name: str, own_addresses: bool = False) -> str:
    """PUBLIC_SETUP_SITE for this name, only before the server is ready and when the certificate is there. bind:
    behind the owner's reverse proxy the box's own https site holds 443 on its loopback addresses, so this one listens
    on the machine's other addresses only (own_addresses: a wildcard 443 couldn't open next to it), IPv4 and IPv6."""
    bind = None
    try:
        from . import setuptls, state
        st = state.load_state()
        if not setuptls.available() or (st.get("phase") == "ready" and not setuptls.in_grace(st)):
            return ""
        if own_addresses:
            from . import hw
            bind = hw.addresses() + hw.ipv6_addresses()
    except (ImportError, AttributeError):  # only the template tests' stubbed package
        return ""
    if bind is not None:
        bind = [a for a in bind if _PROXY_WORD.fullmatch(a) and not a.startswith("127.")]
        if not bind:
            return ""
    return _limited(PUBLIC_SETUP_SITE, template=True, define=False).format(
        server_name=server_name, bind=f"\tbind {' '.join(bind)}\n" if bind else "")


def caddy_anywhere(server_name: str, acme: dict, acme_directory: str, extra_roots: bool,
                   proxy_from: str | None = None) -> str:
    """A tinhat.me name. proxy_from: the relay's tunnel address, when friends come through the Tin Hat relay."""
    return _caddy_public(server_name, acmedns_tls(acme), acme_directory, extra_roots, proxy_from)


# ---- former names (move.py: "Move to your own domain") -----------------------------------------------------------
# A server that moved keeps answering its old name while it lasts: apps that still use it reach the same chat server,
# its .well-known says where the server went (files written by refresh_configs under /srv/wk/former/<name>), browsers
# are sent to the new address, and the dashboard still opens there. Media of the old name (mxc://OLD/…, also inside
# encrypted messages, which nobody but the members' devices can rewrite) is this server's, under every name.
CADDY_FORMER_SITE = """
# Former name {old}: this server moved to {new}.
https://{old} {{
{tls}	encode zstd gzip
	import tinhat_headers
{hsts}{media}	handle /.well-known/matrix/* {{
		root * /srv/wk/former/{old}
		header Access-Control-Allow-Origin *
		header Content-Type application/json
		header Cache-Control "no-cache"
		file_server
	}}
	handle /_matrix/* {{
		import tinhat_no_multipart
		reverse_proxy 127.0.0.1:8008
	}}
	handle /_synapse/client/* {{
		import tinhat_no_multipart
		reverse_proxy 127.0.0.1:8008
	}}
	# Call sign-ins go to the Tin Hat API first (calltoken.mjs): it asks lk-jwt for a token only when the caller is in
	# that room. Only lk-jwt's health check goes to it directly. Older Element Call versions post the sign-in to the
	# focus URL itself (no /sfu/get after it).
	handle /livekit/jwt/healthz {{
		rewrite * /healthz
		reverse_proxy 127.0.0.1:8070
	}}
	handle /livekit/jwt {{
		rewrite * /calltoken/sfu/get
		request_body {{
			max_size 64KB
		}}
		reverse_proxy 127.0.0.1:3001 {{
			header_up X-Forwarded-For {{client_ip}}
		}}
	}}
	handle_path /livekit/jwt/* {{
		rewrite * /calltoken{{path}}
		request_body {{
			max_size 64KB
		}}
		reverse_proxy 127.0.0.1:3001 {{
			header_up X-Forwarded-For {{client_ip}}
		}}
	}}
	handle_path /livekit/sfu* {{
		reverse_proxy 127.0.0.1:7880
	}}
	@admin path /admin /admin/*
	handle @admin {{{admin_gate}
		reverse_proxy 127.0.0.1:8090
	}}
	handle {{
		redir https://{new}{{uri}} 302
	}}
}}
"""


CADDY_PREFLIGHT_SITE = """
# Moving here (move.py): the new address's certificate comes before anything moves; this site goes with the switch.
https://{name} {{
	tls {{
		issuer acme {{
			dir {acme_directory}
{trusted}{tls_dns}			propagation_timeout 3m
		}}
{policy}	}}
	respond "This Tin Hat server is moving here. Try again in a minute." 503
}}
"""


# Moving behind the owner's reverse proxy (move.py): the proxy holds the new address's certificate, so before anything
# moves the server checks that https://NEW leads here. A server that isn't behind a proxy yet gets the proxy's port for
# that check only (home-network addresses, as the real one); the switch writes the real site.
CADDY_PROXY_PREFLIGHT_SITE = """
# Moving behind your reverse proxy (move.py): it should send the new address here; this site goes with the switch.
http://:{port} {{
	@home remote_ip private_ranges{own_ips}
	handle @home {{
		# A move to a new address behind your proxy (move.py): its one-off check answers on this port only, from a
		# file the web server serves itself (only while the check runs; never cached).
		handle /_tinhat/move-check {{
			header Cache-Control no-store
			root * /srv/wk/move-check
			rewrite * /{{http.request.host}}
			file_server
		}}
		handle {{
			respond "This Tin Hat server is moving here. Try again in a minute." 503
		}}
	}}
	handle {{
		respond "Only your reverse proxy connects here." 403
	}}
}}
"""


def caddy_proxy_preflight(port: int, addresses: list[str]) -> str:
    """addresses: this machine's own (hw.addresses()): a proxy on this same machine connects from one of them."""
    own_ips = "".join(f" {a}/32" for a in addresses if ":" not in a and re.fullmatch(r"[0-9.]+", a))
    return CADDY_PROXY_PREFLIGHT_SITE.format(port=int(port), own_ips=own_ips)


def is_hostname(name: str) -> bool:
    return bool(_HOSTNAME.fullmatch(name or ""))


def caddy_preflight(name: str, tls_dns: str, acme_directory: str, extra_roots: bool, setup: bool = False) -> str:
    """A site for the move's new name that only gets its certificate (DNS-01 through the owner's provider: tls_dns from
    owndomain.caddy_tls) and says "moving here", added to whatever Caddyfile the server runs before the move.
    setup: that Caddyfile has the setup page's catch-all https site (has_setup_site): the new name then needs a TLS
    policy of its own (NAMED_TLS_POLICY), or its handshakes get the setup certificate and the move's wait fails (S3)."""
    if not _HOSTNAME.fullmatch(name) or not re.fullmatch(r"https://[A-Za-z0-9.:/_-]+", acme_directory):
        raise ValueError("not a name or an ACME directory the Caddyfile can take")
    return CADDY_PREFLIGHT_SITE.format(name=name, acme_directory=acme_directory, tls_dns=tls_dns,
                                       policy=NAMED_TLS_POLICY if setup else "",
                                       trusted="\t\t\ttrusted_roots /etc/tinhat-ca/extra-roots.pem\n" if extra_roots else "")


def former_media(new: str, former: list[str]) -> str:
    """Rewrite rules for a site block: media requests for a former name go to this server's own media."""
    out = ""
    for i, old in enumerate(former):
        if not _HOSTNAME.fullmatch(old):
            continue
        tag = f"former{i}"
        rx = old.replace(".", "\\.")
        out += (f"\t# media of the former name {old} (also inside encrypted messages) is this server's\n"
                f"\t@{tag} path_regexp {tag} ^/_matrix/(client/v1/media|media/v3|media/r0)/(download|thumbnail)/{rx}/(.*)$\n"
                f"\trewrite @{tag} /_matrix/{{re.{tag}.1}}/{{re.{tag}.2}}/{new}/{{re.{tag}.3}}\n")
    return out


def with_former_names(caddyfile: str, new: str, former: list[tuple[str, str | None]]) -> str:
    """The Caddyfile with the former names: [(name, tls)] where tls is "internal" (a .local name, the server's own CA),
    the DNS lines of a `tls` block (a tinhat.me name, an own domain), or None (media only: the old name doesn't come
    here any more, e.g. behind the owner's reverse proxy)."""
    names = [n for n, _ in former if _HOSTNAME.fullmatch(n) and n != new]
    if not names:
        return caddyfile
    media = former_media(new, names)
    gate = admin_gate()
    # while the setup page's catch-all https site is in the file (the 30 min after setup), every named site needs a TLS
    # policy of its own (NAMED_TLS_POLICY; review S3), the former names' too
    policy = NAMED_TLS_POLICY if has_setup_site(caddyfile) else ""
    out = caddyfile.replace("\timport tinhat_headers\n", "\timport tinhat_headers\n" + media)
    for old, tls in former:
        if old not in names or tls is None:
            continue
        if tls == "internal":
            tls_block = f"\ttls internal {{\n{policy}\t}}\n" if policy else "\ttls internal\n"
        else:
            tls_block = f"\ttls {{\n{tls}\t\tpropagation_timeout 3m\n{policy}\t}}\n"
        # a publicly trusted certificate (a tinhat.me name, an own domain) gets HSTS like the server's own name; a
        # .local name (the server's own CA) never does
        out += CADDY_FORMER_SITE.format(old=old, new=new, tls=tls_block, media=media, admin_gate=gate,
                                        hsts="" if tls == "internal" else HSTS)
    return out


def wellknown_former_client(new: str, calls: bool, version: str, features: dict | None = None, recorder: str = "",
                            web: str = "", owner: str = "") -> str:
    """The former name's .well-known/matrix/client: the new address (apps that discover through the old name go
    there), and dev.tinhat.moved_to so Tin Hat can say the server moved."""
    doc = json.loads(wellknown_client(new, calls, version, features=features, recorder=recorder, web=web, owner=owner))
    doc["dev.tinhat.moved_to"] = new
    return json.dumps(doc, indent=1) + "\n"


def caddy_domain(server_name: str, tls_dns: str, acme_directory: str, extra_roots: bool) -> str:
    """The owner's own domain: DNS-01 through their DNS provider (owndomain.caddy_tls)."""
    return _caddy_public(server_name, tls_dns, acme_directory, extra_roots)


#: the setup site is a catch-all on 443 with a certificate loaded from files; without a TLS connection policy of its own,
#: the named site's handshakes fell to the catch-all's policy and got the SETUP certificate (Astra on 01b6fc4; proven
#: with Caddy 2.10.2 on the lab VM). Any option in the named site's tls block gives it an SNI-matched policy first;
#: this one changes nothing (Caddy's defaults).
NAMED_TLS_POLICY = "\t\tprotocols tls1.2 tls1.3\n"


def has_setup_site(caddyfile: str) -> bool:
    """Whether a Caddyfile has the setup page's catch-all https site (PUBLIC_SETUP_SITE: its certificate files)."""
    return "/data/tinhat-setup/" in (caddyfile or "")


def _caddy_public(server_name: str, tls_dns: str, acme_directory: str, extra_roots: bool,
                  proxy_from: str | None = None) -> str:
    setup = setup_site(server_name)
    return CADDY_ANYWHERE.format(
        app_links=APP_LINKS_ROUTE,
        api_routes=CADDY_API, headers_snippet=HEADERS_SNIPPET, web_app=web_app_block(), admin_gate=admin_gate(),
        setup_site=setup, relay_servers=CADDY_RELAY_SERVERS.format(proxy_from=proxy_from) if proxy_from else "", hsts=HSTS,
        server_name=server_name, date=datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        acme_directory=acme_directory, tls_dns=tls_dns + (NAMED_TLS_POLICY if setup else ""),
        acme_ca_root="\tacme_ca_root /etc/tinhat-ca/extra-roots.pem\n" if extra_roots else "")


def caddy_lan(server_name: str) -> str:
    return CADDY_LAN.format(server_name=server_name, app_links=APP_LINKS_ROUTE, date=datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
                            api_routes=CADDY_API, headers_snippet=HEADERS_SNIPPET, web_app=web_app_block())


# ---- the Tin Hat API ------------------------------------------------------------------------------------------

# The Tin Hat API on this server (api/ in the repository; apiconf.py): the service on 127.0.0.1:3001 and the games
# catalogue on :3003. Invite codes (/api/admin/*) stay with the manager (its /tinhat-api/admin/*). Caddy sorts these by
# path, longest first. Every route hands over the caller's address as Caddy worked it out (behind the owner's proxy:
# the real client, not the proxy), so the API's per-address limits count people, not the proxy.
CADDY_API = """\
	handle_path /api/admin/* {
		rewrite * /tinhat-api/admin{uri}
		reverse_proxy 127.0.0.1:8090 {
			header_up X-Forwarded-For {client_ip}
		}
	}
	handle_path /api/play/* {
		request_body {
			max_size 64KB
		}
		reverse_proxy 127.0.0.1:3001 {
			header_up X-Forwarded-For {client_ip}
		}
	}
	handle_path /api/games/* {
		reverse_proxy 127.0.0.1:3003 {
			header_up X-Forwarded-For {client_ip}
		}
	}
	handle_path /api/soundboard/* {
		request_body {
			max_size 4MB
		}
		reverse_proxy 127.0.0.1:3001 {
			header_up X-Forwarded-For {client_ip}
		}
	}
	handle_path /api/guest/* {
		rewrite * /guest{uri}
		reverse_proxy 127.0.0.1:3001 {
			header_up X-Forwarded-For {client_ip}
		}
	}
	handle_path /api/gifs/* {
		rewrite * /gif{uri}
		reverse_proxy 127.0.0.1:3001 {
			header_up X-Forwarded-For {client_ip}
		}
	}
	handle_path /api/watch/* {
		rewrite * /youtube{uri}
		reverse_proxy 127.0.0.1:3001 {
			header_up X-Forwarded-For {client_ip}
		}
	}
	handle_path /api/logs/* {
		request_body {
			max_size 12MB
		}
		rewrite * /logs{uri}
		reverse_proxy 127.0.0.1:3001 {
			header_up X-Forwarded-For {client_ip}
		}
	}
	handle_path /api/speedtest/* {
		request_body {
			max_size 12MB
		}
		rewrite * /speedtest{uri}
		reverse_proxy 127.0.0.1:3001 {
			header_up X-Forwarded-For {client_ip}
		}
	}
	handle_path /api/reports/* {
		request_body {
			max_size 1MB
		}
		rewrite * /reports{uri}
		reverse_proxy 127.0.0.1:3001 {
			header_up X-Forwarded-For {client_ip}
		}
	}
	handle_path /api/* {
		request_body {
			max_size 1MB
		}
		reverse_proxy 127.0.0.1:3001 {
			header_up X-Forwarded-For {client_ip}
		}
	}
"""


# ---- LiveKit ------------------------------------------------------------------------------------------------

LIVEKIT_YAML = """\
# Tin Hat Server — LiveKit (calls), written by the setup wizard on {date}.
port: 7880
bind_addresses: ["127.0.0.1"]
rtc:
  tcp_port: {tcp_port}
  # One UDP port for every call (instead of a range): two ports to forward instead of thousands.
  udp_port: {udp_port}
  use_external_ip: {use_external_ip}
  # Docker's own networks live in 198.18.0.0/15 on this box (/etc/docker/daemon.json), plus whatever ranges an
  # existing Docker uses on the owner's own machine: never offer them to callers.
  ips:
    excludes: {excludes}
{turn_servers}{node_ip}turn:
  enabled: false
keys:
  {key}: {secret}
room:
  auto_create: true
  empty_timeout: 300
  max_participants: 100
  enabled_codecs:
    - mime: audio/opus
    - mime: video/vp8
    - mime: video/vp9
    - mime: video/h264
    - mime: video/av1
logging:
  level: info
  sample: false
"""


def livekit_yaml(s: dict, use_external_ip: bool = False, public_ip: str | None = None, tcp_port: int = 7881,
                 udp_port: int = 7882) -> str:
    """public_ip (from anywhere): callers outside the home get the home's public address, and callers at home still
    get the server's own address (advertise_internal_ip, LiveKit 1.13+), so calls work even on routers that can't
    loop traffic back in. Home-network mode leaves both out."""
    node = f"  node_ip: {public_ip}\n  advertise_internal_ip: true\n" if public_ip else ""
    return LIVEKIT_YAML.format(
        turn_servers=_turn_servers(s),
        date=datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        key=s["livekit_key"],
        secret=s["livekit_secret"],
        use_external_ip="true" if use_external_ip else "false",
        node_ip=node,
        tcp_port=int(tcp_port),
        udp_port=int(udp_port),
        excludes=json.dumps(["198.18.0.0/15"] + [n for n in _docker_subnets() if n != "198.18.0.0/15"]),
    )


def _turn_servers(s: dict) -> str:
    """The owner's TURN server (state `api.turn`, credential in secrets): LiveKit hands it to callers whose network
    blocks UDP. Empty when none is set."""
    from . import apiconf
    t = apiconf.settings().get("turn")
    cred = s.get("turn_credential") or ""
    if not t or not cred:
        return ""
    return (f"  # The owner's TURN server (dashboard → Features), for callers whose network blocks UDP.\n"
            f"  turn_servers:\n    - host: {t['host']}\n      port: {int(t['port'])}\n      protocol: {t['protocol']}\n"
            f"      username: {json.dumps(str(t['username']))}\n      credential: {json.dumps(cred)}\n")


def _docker_subnets() -> list[str]:
    from . import config, hw
    return hw.docker_subnets() if config.own_machine() else []


# ---- discovery + compose ------------------------------------------------------------------------------------

def wellknown_client(server_name: str, calls: bool = True, version: str = "", moved_from: list[str] | None = None,
                     features: dict | None = None, recorder: str = "", web: str = "", owner: str = "") -> str:
    """moved_from: the names this server had before it moved to its own domain (move.py), so the apps can say where
    an account came from (dev.tinhat.moved_from). features: apiconf.features() — what this server offers beyond chat,
    so the apps show exactly what works here (only an explicit false hides a feature); recorder: the Memories
    recorder's account, while Memories is on. web: the web app's own address when it isn't the server's (Features →
    Web app address, a server on its own domain whose front page is another site: example.com → chat.example.com);
    announced as dev.tinhat.server.web either way, so the phone apps find the web app from a bare domain. owner: the
    server owner's Matrix id (apiconf.owner), announced as account.owner so the apps refuse "Delete my account" for
    it (docs/ACCOUNT-SAFETY.md); left out when unknown."""
    feats = dict(features) if features else {"calls": bool(calls)}
    feats["calls"] = bool(calls)
    offer = {"server": version or "dev", "api": f"https://{server_name}/api", "web": f"https://{web or server_name}",
             "features": feats,
             # no email here: a forgotten password is the owner's to reset (dashboard → People), and the apps say so
             "account": {"password_reset": "owner"}}
    if owner:
        offer["account"]["owner"] = owner
    if feats.get("memories") and recorder:
        offer["recorder"] = recorder
    doc = {"m.homeserver": {"base_url": f"https://{server_name}"},
           # Marks a Tin Hat server (the names service's weekly check looks for it); the apps find the Tin Hat API,
           # the features and the recorder here.
           "dev.tinhat.server": offer}
    if calls:  # the apps only offer calls when the server announces a call service
        doc["org.matrix.msc4143.rtc_foci"] = [{"type": "livekit", "livekit_service_url": f"https://{server_name}/livekit/jwt"}]
    if moved_from:
        doc["dev.tinhat.moved_from"] = list(moved_from)
    return json.dumps(doc) + "\n"


# ---- the phone apps' links (docs/DEEPLINKS.md) -------------------------------------------------------------------
# The Tin Hat apps for iOS (team 3XKTU7LCGT, bundle dev.tinhat.TinHat) and Android (dev.tinhat.android, signed with the
# release key; its certificate's SHA-256 is public). The names service serves the same two documents at tinhat.me
# (names/tinhat_names/applinks.py; a test keeps them equal): both platforms verify a wildcard (*.tinhat.me) there.
IOS_APP_IDS = ("3XKTU7LCGT.dev.tinhat.TinHat",)
ANDROID_PACKAGE = "dev.tinhat.android"
ANDROID_CERT_SHA256 = ("C9:EC:B6:BA:A1:6C:59:4C:E9:7B:97:A1:0B:CA:36:CE:B6:16:13:65:52:CE:FA:A0:8A:08:E8:8A:AA:F0:FE:20",)
# The web app routes in the fragment (web/src/app/router.ts): a room or a message, a profile, an invitation to
# create an account (#/register?token=…). Only these open the app; the front page, /admin, /api, /call/ (a guest
# link is for people without an account) and everything else stay in the browser.
APP_LINK_FRAGMENTS = (("/room/*", "a room or a message"), ("/user/*", "someone's profile"),
                      ("/register", "making an account"),
                      ("/register?token=*", "an invitation to make an account"))


def apple_app_site_association() -> str:
    comps = [{"/": "/", "#": f, "comment": c} for f, c in APP_LINK_FRAGMENTS]
    # links only: no webcredentials / get_login_creds (sharing saved sign-ins is a domain-wide grant of its own; not
    # part of this, review 2026-10-26)
    return json.dumps({"applinks": {"details": [{"appIDs": list(IOS_APP_IDS), "components": comps}]}}, indent=1) + "\n"


def assetlinks() -> str:
    return json.dumps([{"relation": ["delegate_permission/common.handle_all_urls"],
                        "target": {"namespace": "android_app", "package_name": ANDROID_PACKAGE,
                                   "sha256_cert_fingerprints": list(ANDROID_CERT_SHA256)}}], indent=1) + "\n"


def wellknown_server(server_name: str) -> str:
    # lk-jwt-service checks a caller's OpenID token through the federation discovery of the server name.
    return json.dumps({"m.server": f"{server_name}:443"}) + "\n"


def _self_ip() -> str:
    from . import config, hw
    if not config.own_machine():
        return config.SELF_IP_APPLIANCE
    if config.proxy_only():  # the machine's own web server has 443: the name leads to it, at the machine's address
        return (hw.addresses() or [config.SELF_IP_OWN])[0]
    return config.SELF_IP_OWN


def compose_env(server_name: str, s: dict, lan: bool, bundle: bool = False) -> str:
    lines = {
        "TINHAT_SERVER_NAME": server_name,
        "POSTGRES_PASSWORD": s["postgres_password"],
        "LIVEKIT_KEY": s["livekit_key"],
        "LIVEKIT_SECRET": s["livekit_secret"],
        # lk-jwt reaches this box through its own Caddy. Home-network mode: the box's own CA is all it needs.
        # From anywhere: the system's roots (Let's Encrypt), plus the lab's roots in the lab (one combined file).
        "JWT_CA_FILE": "/etc/tinhat-ca/root.crt" if lan else ("/etc/tinhat-ca/bundle.pem" if bundle else ""),
        # Caddy's DNS-01 calls to the names service: system roots, plus the lab's in the lab.
        "CADDY_CA_FILE": "/etc/tinhat-ca/bundle.pem" if bundle else "",
        # Where this machine answers its own name (lk-jwt's extra_hosts; the same address /etc/hosts gives it).
        "TINHAT_SELF_IP": _self_ip(),
        # the games database's loopback port (play.db_port: 5433, or a free spare on a machine where it is taken)
        "TINHAT_PLAY_DB_PORT": str(_play_db_port()),
    }
    return "".join(f"{k}={v}\n" for k, v in lines.items())


def _play_db_port() -> int:
    """(Never fails a config write: any trouble = 0, i.e. no games database for now; Synapse is never affected.)"""
    from . import play
    try:
        return play.db_port()
    except Exception:  # noqa: BLE001
        play.log.exception("games database: choosing the port")
        return 0


# ---- in front of the manager: limits on every route to it (M15) ------------------------------------------------------
# The manager is aiohttp, partly reachable before any sign-in, and older servers run the operating system's aiohttp
# with known advisories (pyenv.py). It only ever sees what Caddy passes on, so on every route to it Caddy refuses:
#   - a compressed request body (nothing legitimate sends one; one that inflates is a disk-filling bomb: 415);
#   - a body over 1 MB, or one that takes over 30 s to arrive (the manager reads at most 64 KB of JSON itself);
#     except the setup's speed test (110 MB in 5 min; the manager stops at 100 MB) and a backup uploaded for a
#     restore (a whole server's backup, media included: 1 TB, no deadline: it may come over a slow network).
#     The deadline is set only for a request that HAS a body (a Content-Length above 0, or chunked): Go arms it for a
#     bodiless one too, where nothing clears it, and on HTTP/1.1 it then cuts the response (a backup download, a
#     support report, a restart that takes a while) when it passes. With a body, Go clears it once the body is read.
#     HTTP/2 can stream a body with neither header, so every HTTP/2 request without a Content-Length gets the deadline
#     too (assembly 0.3.4, finding F): there it bounds only the body; a bodiless request's response is never cut
#     (proven on Caddy 2.10.2 over TLS: a 150 MB download slower than the deadline completes). Exactly HTTP/2: HTTP/3
#     keeps the 0.3.3 behaviour until it is proven the same way.
# A Caddyfile that serves nothing but the manager (before setup) also gets short header and idle timeouts for its
# whole server (Caddy's defaults: 1 min, 5 min); one that serves Synapse and calls keeps Caddy's.
# Applied here, to every `reverse_proxy 127.0.0.1:8090` in the templates, so no route to the manager (now or added
# later) goes without; Synapse's and LiveKit's routes are left as they are. The import goes right after the proxy
# directive (and its block): Caddy sorts what a handle block (or a site) holds by directive order, so the limits still
# come first; never inside a `route` block, which keeps the written order (test_manager_limits checks every rendered
# Caddyfile, and with TINHAT_TEST_CADDY the order Caddy itself makes of it). `request_body read_timeout` is Caddy 2.10's
# (our image: tinhat/caddy:2.10.2-dns); a Caddy upgrade must pass that test first.
MANAGER_LIMITS = """\
(tinhat_manager_limits) {
	@tinhat_mgr_encoded header Content-Encoding *
	respond @tinhat_mgr_encoded "Compressed requests aren't accepted here." 415
	@tinhat_mgr_restore path /admin/setup/restore/upload
	request_body @tinhat_mgr_restore {
		max_size 1TB
	}
	@tinhat_mgr_speed path /admin/setup/speed/up
	request_body @tinhat_mgr_speed {
		max_size 110MB
	}
	@tinhat_mgr_other not path /admin/setup/restore/upload /admin/setup/speed/up
	request_body @tinhat_mgr_other {
		max_size 1MB
	}
	@tinhat_mgr_sized {
		not path /admin/setup/restore/upload /admin/setup/speed/up
		header_regexp Content-Length ^0*[1-9]
	}
	request_body @tinhat_mgr_sized {
		read_timeout 30s
	}
	@tinhat_mgr_chunked {
		not path /admin/setup/restore/upload /admin/setup/speed/up
		header Transfer-Encoding *
	}
	request_body @tinhat_mgr_chunked {
		read_timeout 30s
	}
	@tinhat_mgr_h2 {
		not path /admin/setup/restore/upload /admin/setup/speed/up
		protocol http/2
		not header Content-Length *
	}
	request_body @tinhat_mgr_h2 {
		read_timeout 30s
	}
	@tinhat_mgr_speed_sized {
		path /admin/setup/speed/up
		header_regexp Content-Length ^0*[1-9]
	}
	request_body @tinhat_mgr_speed_sized {
		read_timeout 5m
	}
	@tinhat_mgr_speed_chunked {
		path /admin/setup/speed/up
		header Transfer-Encoding *
	}
	request_body @tinhat_mgr_speed_chunked {
		read_timeout 5m
	}
	@tinhat_mgr_speed_h2 {
		path /admin/setup/speed/up
		protocol http/2
		not header Content-Length *
	}
	request_body @tinhat_mgr_speed_h2 {
		read_timeout 5m
	}
}

"""
MANAGER_ONLY_TIMEOUTS = """\
	servers {
		timeouts {
			read_header 10s
			idle 2m
		}
	}
"""
_TO_MANAGER = re.compile(r"(\t+)reverse_proxy 127\.0\.0\.1:8090( \{\{?)?$")


def limit_manager(t: str, *, template: bool, define: bool = True, manager_only: bool = False) -> str:
    """t with `import tinhat_manager_limits` ahead of every route to the manager. template: t is a str.format template
    (braces doubled). define: t is a whole Caddyfile (the snippet goes right after its global options, before anything
    can import it); a part that is added to one (a former name's site, CADDY_API) uses that file's. manager_only: the
    whole Caddyfile is the manager's (before setup): its servers get MANAGER_ONLY_TIMEOUTS."""
    esc = (lambda s: s.replace("{", "{{").replace("}", "}}")) if template else (lambda s: s)
    lines = t.splitlines(keepends=True)
    for i in reversed(range(len(lines))):
        m = _TO_MANAGER.match(lines[i].rstrip("\n"))
        if not m:
            continue
        end = i
        if m.group(2):  # the directive's own block: up to its closing brace, at the same indentation
            end = next((j for j in range(i + 1, len(lines)) if lines[j].rstrip("\n") == m.group(1) + esc("}")), None)
            if end is None:
                raise ValueError(f"line {i + 1}: the manager's reverse_proxy block doesn't close")
        lines.insert(end + 1, f"{m.group(1)}import tinhat_manager_limits\n")
    out = "".join(lines)
    if define:
        lines = out.splitlines(keepends=True)
        start = next((i for i, l in enumerate(lines) if l.rstrip("\n") == esc("{")), None)
        end = None if start is None else next(
            (i for i in range(start + 1, len(lines)) if lines[i].rstrip("\n") == esc("}")), None)
        if end is None:
            raise ValueError("no global options block to put the limits after")
        lines[end + 1:end + 1] = ["\n", esc(MANAGER_LIMITS).rstrip("\n") + "\n"]
        if manager_only:
            lines[end:end] = [esc(MANAGER_ONLY_TIMEOUTS)]
        out = "".join(lines)
    return out


def _limited(t: str, **kw) -> str:
    """limit_manager(), but never a manager that can't start (this runs when the module is imported): a template it
    can't place the limits in stays as it was, and test_manager_limits fails on it."""
    try:
        return limit_manager(t, **kw)
    except ValueError:
        return t


CADDY_SETUP = _limited(CADDY_SETUP, template=False, manager_only=True)
CADDY_SETUP_PROXY_ONLY = _limited(CADDY_SETUP_PROXY_ONLY, template=False, manager_only=True)
CADDY_SETUP_TLS = _limited(CADDY_SETUP_TLS, template=False, manager_only=True)
CADDY_LAN = _limited(CADDY_LAN, template=True)
CADDY_ANYWHERE = _limited(CADDY_ANYWHERE, template=True)
CADDY_PROXY = _limited(CADDY_PROXY, template=True)
CADDY_PROXY_OWN_SITES = _limited(CADDY_PROXY_OWN_SITES, template=True, define=False)
CADDY_FORMER_SITE = _limited(CADDY_FORMER_SITE, template=True, define=False)
CADDY_API = _limited(CADDY_API, template=False, define=False)


# ---- the deny-list at the edge (netrules.py; docs/NETWORK-RULES.md) -------------------------------------------------
# A federation request carries `Authorization: X-Matrix origin=…,key=…,sig=…`. Caddy refuses one whose origin claims a
# blocked server with 403 before Synapse works on it. The pattern follows how Synapse 1.145 itself reads the header
# (synapse/federation/transport/server/_base.py _parse_auth_header), so no spelling Synapse would take for a blocked
# server gets past it:
#   - the value must start "X-Matrix " (one or more spaces); parameters are split at commas with blanks around them;
#     a parameter's name is compared without regard to case, its value runs to the next comma;
#   - an unquoted value is the origin as it stands; a value starting with a quote loses its first AND last character
#     (whatever the last one is) and then every backslash-escape (\x -> x);
#   - every Authorization header is looked at (Synapse takes the origin of the last X-Matrix one: any of them claiming
#     a blocked server is refused);
#   - the name is matched without regard to case, with or without a trailing dot, and with anything after a colon:
#     Synapse reads the port with Python's int() ("+8448", "8_448", " 8448" and other scripts' digits all count:
#     astra max r1), and every one of those reaches the same machine.
# Anything Caddy refuses here is a request that claims to come from a blocked server; a forged claim only hurts the
# forger. Statistics and automatic sanctions never come from this parse (design A4/A7).
FED_DENY_REFUSED = "This server doesn't accept requests from that server."
_FED_HANDLE = re.compile(r"^(\t+)handle /_matrix/\* \{$")
_FED_NAME = re.compile(r"[a-z0-9.-]{1,253}")


def _rx_char(c: str, escaped: bool) -> str:
    lit = re.escape(c) if c in ".-" else c
    return (r"\\?" + lit) if escaped else lit


def fed_deny_regex(names) -> str:
    """The RE2 pattern (also valid for Python's re) an Authorization header value matches when it claims one of
    `names` (lower-case server names, netrules.normalize_block) as its X-Matrix origin."""
    ns = sorted({n for n in names or [] if isinstance(n, str) and _FED_NAME.fullmatch(n)})
    if not ns:
        raise ValueError("no server names")
    plain = "|".join("".join(_rx_char(c, False) for c in n) for n in ns)
    esc = "|".join("".join(_rx_char(c, True) for c in n) for n in ns)
    end = r"[ \t]*(?:,|$)"
    return (r"^X-Matrix +(?:.*,[ \t]*)?(?i:origin)=(?i:"
            rf"(?:{plain})\.?(?::[^,]*)?{end}"
            rf"|\"(?:{esc})(?:\\?\.)?(?:\\?:[^,]*)?[^,]{end})")


_FED_DENY_LINE = re.compile(r"^\t+(?:@tinhat_blocked_origin_[0-9]+ header_regexp Authorization `[^`\n]*`|"
                            r"respond @tinhat_blocked_origin_[0-9]+ \"[^\"\n]*\" 403)\n?$")


def strip_fed_deny(caddyfile: str) -> str:
    """caddyfile without the lines with_fed_deny put in."""
    return "".join(l for l in caddyfile.splitlines(keepends=True) if not _FED_DENY_LINE.match(l))


def _goes_to_synapse(lines, i: int) -> bool:
    """Whether the block body starting at lines[i] goes to Synapse: its proxy line, after the multipart refusal when it
    has one (a Caddyfile written before that refusal existed doesn't)."""
    if i < len(lines) and lines[i].strip() == "import tinhat_no_multipart":
        i += 1
    return i < len(lines) and lines[i].strip().startswith("reverse_proxy 127.0.0.1:8008")


def with_fed_deny(caddyfile: str, names) -> str:
    """caddyfile (rendered) with the deny-list's refusal first in every `handle /_matrix/* {` block that goes to
    Synapse (the plain-http sites' blocks only redirect); as it was when nothing is blocked."""
    ns = sorted({n for n in names or [] if isinstance(n, str) and _FED_NAME.fullmatch(n)})
    if not ns:
        return caddyfile
    rx = fed_deny_regex(ns)
    if "`" in rx:
        raise ValueError("a backtick in the pattern")
    lines = caddyfile.splitlines(keepends=True)
    out, k = [], 0
    for i, line in enumerate(lines):
        out.append(line)
        m = _FED_HANDLE.match(line.rstrip("\n"))
        if m and _goes_to_synapse(lines, i + 1):
            k += 1
            ind = m.group(1) + "\t"
            out.append(f"{ind}@tinhat_blocked_origin_{k} header_regexp Authorization `{rx}`\n")
            out.append(f"{ind}respond @tinhat_blocked_origin_{k} \"{FED_DENY_REFUSED}\" 403\n")
    return "".join(out)
