#!/usr/bin/env python3
# Turn the config that `workerd compile <wrangler.json> --config-only` writes into
# the one the self-hosted server runs (docs/self-host.md). Called by
# scripts/selfhost.mjs; needs pycapnp (pip install pycapnp).
#
# workerd's wrangler.json mode has no setting for these, so they are patched into
# its Cap'n Proto config:
#   - Outbound requests may reach private addresses (an alert webhook, an AI model
#     or a push relay on the team's own network). wrangler.json mode only allows
#     public ones.
#   - Every place that keeps state is in one data directory.
#   - Settings come from the environment: binding X reads VEIL_X (VEIL_DEBUG,
#     VEIL_LANG: their own name), the same names as the Cloudflare deploy's
#     repository variables. An unset variable is an absent binding.
#   - It listens on the given address.
#
#   selfhost-config.py <in.bin> <out.bin> --schema <workerd.capnp> --imports <dir>
#       --data-dir <dir> --listen <addr> --vars NAME,NAME,...
import argparse
import json
import os
import sys

import capnp

p = argparse.ArgumentParser()
p.add_argument("src")
p.add_argument("out")
p.add_argument("--schema", required=True)
p.add_argument("--imports", required=True)
p.add_argument("--data-dir", required=True)
p.add_argument("--listen", required=True)
p.add_argument("--vars", default="")
a = p.parse_args()

capnp.remove_import_hook()
schema = capnp.load(a.schema, imports=[a.imports])
with open(a.src, "rb") as f:
    cfg = schema.Config.read(f, traversal_limit_in_words=2**40).to_dict()

services = cfg["services"]
names = {s["name"] for s in services}
if "internet" in names:
    sys.exit("selfhost-config: the config already has an 'internet' service; workerd changed, check this script")

# State: workerd puts every store under one root (.wrangler/state/workerd or --data-dir).
roots = [s["disk"]["path"] for s in services if "disk" in s and s["name"].endswith("-do-storage")]
if len(roots) != 1:
    sys.exit(f"selfhost-config: expected one Durable Object storage service, found {len(roots)}; workerd changed, check this script")
root = roots[0]
data = os.path.abspath(a.data_dir)
moved = 0
for s in services:
    for kind in ("disk", "cache"):
        path = s.get(kind, {}).get("path")
        if path and (path == root or path.startswith(root + "/")):
            # One flat directory: workerd creates the subfolders of each store
            # (veil-Room/, D1Database/, Schedule/, r2/) but not the store roots
            # themselves, and an empty Docker volume has none.
            s[kind]["path"] = data
            moved += 1
if moved < 3:
    sys.exit(f"selfhost-config: moved only {moved} stores to the data directory; workerd changed, check this script")

# The app's own Worker: the service the cron and the assets router call.
app = [s for s in services if "worker" in s and any(b["name"] == "ROOM" for b in s["worker"].get("bindings", []))]
if len(app) != 1:
    sys.exit("selfhost-config: cannot find the Veil Worker (the one with the ROOM binding)")
worker = app[0]["worker"]
have = {b["name"] for b in worker.get("bindings", [])}
for name in filter(None, a.vars.split(",")):
    if name in have:
        continue
    env = name if name.startswith("VEIL_") else f"VEIL_{name}"
    worker.setdefault("bindings", []).append({"name": name, "fromEnvironment": env})

# Cron triggers (wrangler.jsonc "triggers"): workerd runs them with its bundled
# /workerd/cron.js Worker, a Durable Object whose alarm calls the app's
# scheduled() handler. Without it the daily cleanup, backups and alerts never run
# and nothing else would notice, so refuse to build.
crons = [
    s for s in services
    if "worker" in s and any(m.get("bundled") == "/workerd/cron.js" for m in s["worker"].get("modules", []))
]
cron_specs = [json.loads(b["json"]) for s in crons for b in s["worker"].get("bindings", []) if b["name"] == "CRONS"]
if len(crons) != 1 or not any(any(v) for spec in cron_specs for v in spec.values()):
    sys.exit("selfhost-config: no cron trigger service (/workerd/cron.js with CRONS) in the compiled config; workerd changed, check this script")

# The default outbound of every Worker is the service named "internet".
services.append({"name": "internet", "network": {"allow": ["public", "private"], "tlsOptions": {"trustBrowserCas": True}}})

for sock in cfg.get("sockets", []):
    sock["address"] = a.listen

msg = schema.Config.new_message(**cfg)
with open(a.out, "wb") as f:
    f.write(msg.to_bytes())
print(f"selfhost-config: wrote {a.out} (data in {data}, listening on {a.listen})")
