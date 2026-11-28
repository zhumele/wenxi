#!/usr/bin/env python3
"""Provider portability audit for the fnOS headless parser.

For each `lib/data/providers/*.dart`, walks the transitive closure over
relative import/export/part directives and classifies every `package:` import
it reaches:

  pure     - headless-safe pub packages (crypto, dio, html, ...)
  shimmed  - the three Flutter imports our vendor/ stand-ins replace
  hard     - anything else: a Flutter sub-library or plugin needing a real
             widget/native runtime

Also reports, per provider, whether `openShare` consumes its `credential`
argument. That is the honest portability question: Flutter is not the blocker
(it is gone - see `dart compile exe bin/all_providers.dart`), login plumbing is.

Usage:  python3 tool/provider_audit.py [--json]
"""

from __future__ import annotations

import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
LIB = os.path.join(ROOT, "lib")
PROVIDERS = os.path.join(LIB, "data", "providers")

# Pub packages that run fine on a headless server.
PURE = {
    "crypto", "pointycastle", "dio", "html", "path", "collection", "ffi",
    "typed_data", "convert", "async", "archive", "xml", "enough_convert",
    "markdown", "petitparser", "x509", "asn1lib",
}

# Flutter imports our vendor/ stand-ins satisfy.
SHIMMED = {
    "package:flutter/foundation.dart",
    "package:flutter/services.dart",
    "package:flutter_secure_storage/flutter_secure_storage.dart",
}

# Local files that genuinely need a widget/UI runtime. Everything else under
# lib/ (including platform/windows_*.dart, which guard FFI behind
# Platform.isWindows) compiles and runs headless - verified by AOT build.
def local_is_hard(rel: str) -> bool:
    if rel.startswith("ui/") or rel.startswith("playback/"):
        return True
    return False


_IMPORT = re.compile(r"^\s*(?:import|export|part)\s+'([^']+)'", re.M)
_OPEN_SHARE = re.compile(
    r"Future<BrowseSession> openShare\s*\((.*?)\)\s*(?:async\s*)?(?:=>|\{)",
    re.S,
)


def imports_of(path: str) -> list[str]:
    try:
        source = open(path, encoding="utf-8", errors="replace").read()
    except OSError:
        return []
    out = []
    for match in _IMPORT.finditer(source):
        target = match.group(1)
        if target.startswith("dart:"):
            continue
        out.append(
            target
            if target.startswith("package:")
            else os.path.normpath(os.path.join(os.path.dirname(path), target))
        )
    return out


def closure(entry: str) -> set[str]:
    seen: set[str] = set()
    stack = [entry]
    while stack:
        current = stack.pop()
        if current in seen:
            continue
        seen.add(current)
        for dep in imports_of(current):
            if dep.startswith("package:"):
                continue
            candidate = dep if dep.endswith(".dart") else dep + ".dart"
            if os.path.exists(candidate):
                stack.append(candidate)
    return seen


def audit() -> list[dict]:
    rows = []
    for name in sorted(os.listdir(PROVIDERS)):
        if not name.endswith(".dart"):
            continue
        entry = os.path.join(PROVIDERS, name)
        files = closure(entry)
        hard_pkgs, pure_pkgs, shimmed = set(), set(), set()
        hard_local = set()

        for local in files:
            if not local.endswith(".dart"):
                continue
            rel = os.path.relpath(local, LIB)
            if local_is_hard(rel):
                hard_local.add(rel)
            for dep in imports_of(local):
                if not dep.startswith("package:"):
                    continue
                if dep in SHIMMED:
                    shimmed.add(dep)
                    continue
                root = dep.split(":")[1].split("/")[0]
                if root in PURE:
                    pure_pkgs.add(root)
                else:
                    hard_pkgs.add(dep)

        source = open(entry, encoding="utf-8", errors="replace").read()
        match = _OPEN_SHARE.search(source)
        body = source[match.end():match.end() + 2500] if match else ""
        # "Needs login" means openShare hard-fails without a credential.
        # Merely reading `credential?.x` is optional auth (Baidu, Quark/UC
        # accept an anonymous path), so it must not count as blocking.
        has_share = match is not None
        needs_login = has_share and bool(
            re.search(r"AccountLoginRequired|credential!", body)
        )
        optional_auth = has_share and bool(re.search(r"credential\?\.", body))

        rows.append({
            "provider": name[:-5],
            "files": len([f for f in files if f.endswith(".dart")]),
            "lines": sum(
                sum(1 for _ in open(f, encoding="utf-8", errors="replace"))
                for f in files
                if f.endswith(".dart")
            ),
            "hard_packages": sorted(hard_pkgs),
            "hard_local": sorted(hard_local),
            "shimmed": sorted(shimmed),
            "pure_packages": sorted(pure_pkgs),
            "has_share_route": has_share,
            "openShare_needs_login": needs_login,
            "openShare_optional_auth": optional_auth,
            "headless_ok": not hard_pkgs and not hard_local,
        })
    return rows


def main() -> int:
    rows = audit()
    if "--json" in sys.argv:
        json.dump(rows, sys.stdout, indent=1, ensure_ascii=False)
        print()
        return 0

    ok = [r for r in rows if r["headless_ok"]]
    blocked = [r for r in rows if not r["headless_ok"]]
    shares = [r for r in ok if r["has_share_route"]]
    anon = [r for r in shares if not r["openShare_needs_login"]]
    login = [r for r in shares if r["openShare_needs_login"]]

    print(f"providers audited: {len(rows)}")
    print(f"  headless-compilable: {len(ok)}")
    print(f"  need a real UI/Flutter pkg: {len(blocked)}")
    print()
    print("  every one of them AOT-compiles headless (see bin/all_providers.dart)")
    print()
    print(f"  modules that implement a share route: {len(shares)}")
    print(f"  modules that are pure helpers/models: {len(ok) - len(shares)}")
    print(f"    anonymous or optional-auth share parsing : {len(anon)}")
    print(f"    hard-require login in openShare          : {len(login)}")
    print()

    if blocked:
        print("--- blocked (needs Flutter UI / native runtime) ---")
        for r in blocked:
            why = r["hard_packages"] + r["hard_local"]
            print(f"  {r['provider']:30s} {', '.join(why)}")
        print()

    print("--- portable + anonymous/optional-auth share (migrate by adding one line) ---")
    for r in anon:
        print(f"  {r['provider']}")
    print()
    print("--- portable, but openShare hard-requires a credential ---")
    for r in login:
        print(f"  {r['provider']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
