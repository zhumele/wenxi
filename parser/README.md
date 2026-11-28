# asterlink-parser — headless share-link parser

Headless HTTP service for milestone **M2** of the wenxi → 飞牛 fnOS port.

It takes the Dart share-parsing layer out of the Flutter app and runs it as a
plain HTTP service, so the fnOS package can parse 网盘 share links and manage
网盘 accounts without shipping Flutter.

**Status (T20): feijipan works end to end against the live service** (real
file listings and real, byte-serving download URLs), the first-batch providers
are wired in `_connector()` with subdirectory (`parentId`) support, and the
account store (0600 file, multi-platform/multi-account) with export/import in
the **App's own backup format** is live. See [Selftest](#selftest) for the
exact results and [Provider smoke results](#provider-smoke-results-t20) for
the per-platform live-test table.

---

## Quick start

```bash
# 1. Dart SDK (no system install needed)
curl -L -o /tmp/dartsdk.zip \
  https://storage.googleapis.com/dart-archive/channels/stable/release/3.14.1/sdk/dartsdk-linux-x64-release.zip
unzip -q /tmp/dartsdk.zip -d .dart-sdk
export PATH="$PWD/../../.dart-sdk/dart-sdk/bin:$PATH"   # or anywhere you like

# 2. dependencies
dart pub get

# 3. build
dart compile exe bin/server.dart -o out/asterlink-parser

# 4. run (loopback only)
./out/asterlink-parser          # or: ASTERLINK_PARSER_PORT=9000 ./out/asterlink-parser

# 5. verify
./selftest.sh
```

The binary is self-contained: ~8.1 MB, dynamically linked only against
`libc/libm/libdl/libpthread`. No Dart runtime, no Flutter, no ICU bundle.

## API

Binds `127.0.0.1:8788` by default (`ASTERLINK_PARSER_PORT` or `argv[1]` to
change). **Loopback only — this service does no authentication.** The .fpk
must put its own auth/reverse proxy in front and must never bind it to a
public interface.

Success responses carry `"ok": true`; failures carry
`{"ok": false, "error": ..., "message": ...}`.

### `GET /health`

```json
{"ok":true,"service":"asterlink-parser","version":"0.2.0",
 "providers":[{"id":"Feijipan","name":"小飞机网盘","share":"anonymous",
               "personal":"not_implemented","requiresCredential":false}, ...]}
```

`GET /providers` returns just the provider list. `share` is `anonymous` or
`requires_credential`; `requiresCredential` marks the modules whose openShare
has credential-only routes (c139 口令解析 / wopan 子目录 / xunlei 分享).

### `POST /parse`

```json
{"url": "https://share.feijipan.com/s/0EdkoxGQ", "passcode": "", "parentId": ""}
```

```json
{"ok":true,"platform":"Feijipan","shareId":"0EdkoxGQ","title":"小飞机分享",
 "rootId":"share-root","parentId":"share-root","count":1,
 "files":[{"id":"f:49201272378","name":"microsoft-edge-stable_150.0.4078.48-1_amd64.deb",
           "isDirectory":false,"size":186780672,"parentId":"share-root",
           "modifiedAt":"2026-07-03 23:24:29"}]}
```

`url` may be a whole pasted message (link + 提取码 text); the shared
`LinkParser` extracts the link and passcode. An explicit `passcode` field
overrides whatever the message contained. `parentId` (optional) lists a
subdirectory instead of the share root — pass a directory `id` from a previous
listing; omit it for the root.

### `POST /link`

```json
{"url": "https://share.feijipan.com/s/0EdkoxGQ", "fileId": "f:49201272378",
 "parentId": ""}
```

```json
{"ok":true,"platform":"Feijipan","shareId":"0EdkoxGQ",
 "file":{"id":"f:49201272378","name":"...deb","isDirectory":false,"size":186780672},
 "url":"https://dl-v.feijix.com/storage/files/.../....gz?t=...&sign=...&download_name=...",
 "headers":{"User-Agent":"Mozilla/5.0 (X11; Linux x86_64; ...) Firefox/145.0",
            "Origin":"https://www.feijipan.com",
            "Referer":"https://www.feijipan.com/","Accept-Language":"zh-CN"},
 "profile":"feijipan"}
```

The returned URL is time-limited and **requires the returned headers**
(`Referer` in particular) — pass them through to the downloader verbatim.
`/link` re-reads the share listing before minting the URL, which is the same
membership check upstream does. With `parentId` the file must be a direct
child of that directory; without it the root listing is checked first and
then subdirectories are searched breadth-first (bounded: 50 dirs / 5000
entries), so a file picked from a subdirectory listing works either way.

### Accounts

Accounts are addressed by `(platform, label)`. `platform` is the
`CloudPlatform.key` form (`Baidu`, `Quark`, `Pan115`, …; input matching is
case-insensitive). `label` is a free-form ≤64-char name, default `default`.
One account per platform is **active**: it is what share parsing feeds to the
provider (the first account added becomes active; a PUT with
`"active": true` switches it).

#### `GET /accounts`

```json
{"ok":true,"accounts":[
  {"platform":"Quark","label":"家庭号","hasCredential":true,
   "updatedAt":1795890450689,"note":"...","active":true}]}
```

**Never returns secret material** — only metadata.

#### `PUT /accounts/{platform}`

```json
{"label":"家庭号","credential":{"type":"cookie","value":"SID=..."},
 "note":"optional","active":true}
```

`credential.type` is `cookie` (a full Cookie header string) or `token` (an
access/refresh token, JWT or token JSON). Both are normalized into the
upstream `Credential.fields` conventions (cookie → `primary`/`cookie`;
token → `WebTokens.fields()` output, with c139 also getting
`authorization`), so providers consume them exactly like app-saved logins.
Response: `{"ok":true,"created":bool,"account":{...summary}}`.

#### `DELETE /accounts/{platform}?label=`

Deletes that label, or **every** account of the platform when `label` is
omitted. Response: `{"ok":true,"deleted":n,"removed":[labels]}`.

#### `GET /accounts/export?password=`

Downloads a backup file (`Content-Disposition: attachment;
filename="wenxi-accounts-<timestamp>.json"`). Empty/absent password → plain
`asterlink-backup-v2` JSON; a password (≥6 chars) → the same
`asterlink-backup-v1` PBKDF2+AES-GCM envelope the Flutter app writes. Both
are JSON text and **app-compatible in both directions** — see
[Backup format](#backup-format-app-compatible).

#### `POST /accounts/import`

```json
{"password": "", "data": "<export file content, or a JSON object>"}
```

`data` accepts the export file's text or an already-parsed JSON
object (envelope or bare payload). Response:
`{"ok":true,"results":[{"platform":"Quark","status":"imported|skipped|error",
"message":"...","label":"..."}]}` — one row per account, after a
**read-back verification** against the persisted file. Malformed files or a
wrong password return `400 {"ok":false,"error":"bad_request","message":...}`.

Accepted input shapes: `asterlink-backup-v2` (plain), `asterlink-backup-v1` /
`wenxi-backup-v1` (encrypted), a bare app payload (legacy `cloudAccounts` or
classified `categories.accounts`), and a minimal
`{format:"wenxi-accounts-v1", accounts:[{platform,label,type,value}]}`.

### Errors

| status | when |
|---|---|
| 400 `bad_request` | malformed JSON, missing `url`/`fileId`, no link found, non-share URL, bad account/backup input |
| 404 `not_found` | unknown route |
| 422 `parse_failed` | share expired, wrong/missing 提取码, platform not wired, upstream user-facing failures |
| 500 `internal` | unexpected |

422 responses may carry an additive **`reason`** field —
`need_passcode` | `need_login` | `manual_verify` — as a machine-readable hint
for the UI. It is additive: `error`/`message` keep their T8 meanings (the
selftest pins them), so older clients can keep keying off `message`.

---

## What was actually changed to remove Flutter

The strategy was **not** to rewrite the parser. `lib/` is a byte-for-byte copy
of upstream `wenxi/lib/`, and only the Flutter *packages* were replaced by
local stand-ins under `vendor/`. That keeps the port honest: when upstream
fixes a share site, the same patch applies here.

`lib/` has 462 files and 208 of them import `package:flutter*` — but almost all
of those are UI. What matters is what the **parser's own import closure**
reaches. Measured with `tool/provider_audit.py`:

Across all 51 providers the union of Flutter-touching files is **8** (per
provider it ranges 0–7; `ui/` and `playback/` are never reached). Only three
`package:` imports are involved, and all are covered by `vendor/`.

The 8 files, and why they need Flutter at all:

| # | file | what it needs |
|---|---|---|
| 1 | `data/state_store.dart` | `ChangeNotifier`, `compute`, `FlutterSecureStorage` |
| 2 | `data/state_key.dart` | `MethodChannel`, `AndroidOptions`, `FlutterSecureStorage` |
| 3 | `diagnostics/app_log.dart` | `ChangeNotifier`, `kReleaseMode`/`kProfileMode` |
| 4 | `platform/windows_legacy_state_key.dart` | `Uint8List`, `PlatformException` |
| 5 | `core/operation_progress.dart` | `ValueNotifier` |
| 6 | `data/parser_rules/hub.dart` | `ChangeNotifier` |
| 7 | `platform/quark_transfer_device.dart` | `MethodChannel` (Android device fingerprint) |
| 8 | `data/providers/baidu_app_client.dart` | `MissingPluginException` (catch, to fall back to HTTP) |

All eight compile against `vendor/` with zero edits. Verified two ways: by
`bin/all_providers.dart` (which transitively pulls all of them in), and by a
direct throwaway entry point that imports exactly these eight modules and AOT-
compiles — output `8 flutter-touching files link OK`.

The five files that drive the table below are the ones on the hot path for
share parsing:

| upstream file | imports | symbols used |
|---|---|---|
| `data/parser_rules/hub.dart` | `flutter/foundation.dart` | `ChangeNotifier` |
| `data/state_store.dart` | `flutter/foundation.dart`, `flutter/services.dart`, `flutter_secure_storage` | `ChangeNotifier`, `compute`, `Uint8List`, `visibleForTesting`, `FlutterSecureStorage`, `PlatformException` |
| `data/state_key.dart` | same three | `Uint8List`, `MethodChannel`, `PlatformException`, `FlutterSecureStorage`, `AndroidOptions`, `listEquals` |
| `diagnostics/app_log.dart` | `flutter/foundation.dart` | `ChangeNotifier`, `kReleaseMode`, `kProfileMode`, `Timer` |
| `platform/windows_legacy_state_key.dart` | `flutter/services.dart` | `Uint8List`, `PlatformException` |

### 1. `package:flutter/foundation.dart` → `vendor/flutter/lib/foundation.dart`

Not throwing stubs — real behaviour:

- `ChangeNotifier` — full listener list, `hasListeners`, `notifyListeners()`
  that tolerates a listener mutating the list mid-notification, `dispose()`.
- `compute(callback, message, {debugLabel})` — Flutter's exact signature,
  implemented with `Isolate.run`, so work genuinely leaves the main isolate.
  (The `debugLabel` parameter was the one real API mismatch found: upstream
  passes it, and the first shim version without it failed AOT compilation.)
- `Uint8List` / `Timer` — re-exported from `dart:typed_data` / `dart:async`.
- `kReleaseMode` / `kDebugMode` / `kProfileMode` — from `dart.vm.product`
  environment constants. `kProfileMode` is easy to miss: `app_log.dart`
  reads it, and leaving it out is a hard compile error.
- `listEquals` / `mapEquals` / `setEquals`, `@visibleForTesting`, `@protected`,
  `ValueNotifier`, `VoidCallback`, `debugPrint`.

### 2. `package:flutter/services.dart` → `vendor/flutter/lib/services.dart`

- `PlatformException` — with the same fields upstream catches on.
- `MissingPluginException` — a **separate** type in Flutter, and upstream
  catches it specifically (`baidu_app_client.dart` uses it to detect that the
  native Baidu client is absent and fall back to the HTTP route). Conflating
  the two is a compile error.
- `MethodChannel` — throws `PlatformException('MissingPluginException')` on
  every call, which is exactly what flutter_secure_storage does when its
  plugin is missing. Upstream already treats that as "OS keystore
  unavailable" and falls back to file storage, so **no upstream code needed
  editing**.

### 3. `flutter_secure_storage` → `vendor/flutter_secure_storage/`

A real file-backed store, not a stub: one JSON map per `storageNamespace`
under `<base>/asterlink-parser/secure-store/`, directory `0700`, files `0600`,
mode re-asserted after every write. Dart has no `chmod`, so it shells out —
and **fails the write loudly** rather than silently leaving a world-readable
secret if `chmod` is missing.

Honest limitation: this is weaker than an OS keystore. Anything running as the
same Unix user can read it. It is, however, the same trust boundary as the
plaintext `state-v2.json` snapshot upstream already writes alongside it. The
current service is stateless and never stores account secrets, so this path is
not exercised on the request path — it exists so the whole tree still compiles.

### 4. Platform code that did *not* need changing

`platform/windows_system_proxy.dart` and `platform/windows_legacy_state_key.dart`
appear in almost every provider's import closure, but both guard their
Windows-only FFI behind `Platform.isWindows` (checked before
`DynamicLibrary.open('winhttp.dll')`), so they AOT-compile and run fine on
Linux. This was worth verifying rather than assuming — they look like blockers
in a naive grep.

### Net result

**The Flutter dependency is fully removable.** Evidence, not assertion:

```
$ ./out/all_providers
all 50 provider modules linked OK
```

`bin/all_providers.dart` imports **every** provider module (50 of 51; the 51st,
`github_write.dart`, is a `part of github.dart` and cannot be imported
directly) and compiles to a native binary. Zero edits to any provider.

---

## Provider portability: measured, not estimated

Method — reproducible with `python3 tool/provider_audit.py`:

1. For each `lib/data/providers/*.dart`, compute the transitive closure over
   relative `import`/`export`/`part` directives.
2. Classify every `package:` import in that closure as *pure* (headless-safe
   pub package), *shimmed* (the three Flutter imports `vendor/` replaces), or
   *hard* (a Flutter sub-library or plugin needing a real widget/native
   runtime).
3. Cross-check against the compiler instead of trusting the static pass:
   `dart compile exe bin/all_providers.dart`.

### Result

```
providers audited: 51
  headless-compilable: 51
  need a real UI/Flutter pkg: 0

  modules that implement a share route: 18
  modules that are pure helpers/models: 33
    anonymous or optional-auth share parsing : 14
    hard-require login in openShare          : 4
```

So, of the 51 files in `lib/data/providers/`:

| | count |
|---|---|
| AOT-compile headless with zero edits | **51 / 51** |
| need a WebView | **0** |
| implement a share route | 18 |
| — usable anonymously / with optional auth | **14** |
| — hard-require a credential in `openShare` | 4 (`c139`, `cookie_cloud`, `pikpak`, `wopan`) |
| pure helpers/models (crypto, protocol, session, upload) | 33 |

**No provider needs a WebView.** Every `flutter_inappwebview` reference lives
in `lib/ui/` or `app_services.dart` — `ui/login_webview.dart`,
`ui/ctfile_verification_page.dart`, `ui/guangya_verification_page.dart`,
`ui/quark_sms_verification_page.dart`, `ui/parser_password_web_page.dart`, and
similar. The protocol layer is HTTP-only; the WebView sits *above* it, in
login and interactive-verification UI a headless service does not need.

### The real cost is login, not Flutter

Flutter is a solved problem — it is gone, and `bin/all_providers.dart` proves
it by compiling all 51 modules. What remains is account plumbing:

- **14 share routes work without an account today.** All of them are now
  wired in `_connector()` (T20): `aliyun`, `baidu`, `ctfile`, `feijipan`,
  `github`, `guangya`, `lanzou`, `pan115`, `pan123`, `quark`, `uc`, `tianyi`,
  `xunlei` — plus the `personal_cloud` base class and the `baidu_public_parser`
  helper that the audit counted as separate modules.
- **4 need a credential first** (`c139`, `cookie_cloud`, `pikpak`, `wopan`).
  These are wired too and fed by the file-backed `CredentialStore`
  (`bin/account_store.dart`). Note `cookie_cloud` is not a platform of its own
  — it is the shared CookieCloud login channel that `QuarkConnector` /
  `UcConnector` extend, so quark/uc accounts ride the same store.

Distinguishing "optional auth" from "required" matters: `baidu` and
`quark_uc` read `credential?.x` but have anonymous paths, so a naive
`"credential" in body` grep wrongly calls them blocking. The audit checks for
`AccountLoginRequired` / `credential!` instead.

### Provider smoke results (T20)

Live-tested 2026-11-29 against real public share links (`POST /parse`;
`/link` where noted). "列表" = share listing, "直链" = `/link` download URL.

| platform | 列表 | 直链 | evidence / note |
|---|---|---|---|
| Feijipan | **可用** | **可用** (HTTP 206 bytes) | selftest items 2–4, incl. passcode share |
| Baidu | **可用** | 需登录 | 2 real listings (incl. `pan.baidu.com/s/1abc` → real share 752230239); `/link` → `reason=need_login` |
| Quark | **可用** | 需登录 | listing + subdirectory via `parentId` (3 files); `/link` needs account |
| Uc | **可用** | 未测 | 2 real listings (`drive.uc.cn/s/...`) |
| Wopan | **可用** | 需登录 | real 2.1GB file listed; `/link` consumed the stored test token and correctly reported `need_login` |
| Pan123 | **可用** | 未测 | real listing (`123pan.com/s/...`, without `.html` suffix) |
| Lanzou | **可用** | 未测 | real listing (`wwt.lanzouw.com/...`) |
| Guangya | **可用** | 未测 | real listing (`guangyapan.com/s/...`) |
| Pan115 | 需登录 | — | `reason=need_login`（分享查看要登录） |
| Xunlei | 需登录 | — | 「迅雷分享解析需要先登录」 |
| Ctfile | 需人工验证 | — | 「此城通分享需要安全验证」`reason=manual_verify` |
| Tianyi | 失败（链接失效） | — | 2 个候选公开分享均已取消/过期 |
| Aliyun | 失败（链接失效） | — | 候选公开分享不可访问 |
| GitHub | 失败（网络环境） | — | api.github.com 本机直连与代理均返回 404；代码路径已链通（`bin/all_providers.dart`） |
| C139 | 未验证 | — | 未找到公开分享链接；代码路径已接（口令解析需凭据） |
| PikPak | 未验证 | — | 未找到公开分享链接；代码路径已接 |

8/16 platforms returned real file listings live, exceeding the T20 bar of ≥3.
`need_login` / `manual_verify` rows are exactly the `reason` hints the API
returns.

## Selftest

`./selftest.sh [port]` starts the binary, exercises the parse/link routes
against live feijipan shares, and asserts on the responses. Current result
(2026-11-29, on the contract port 8788):

```
== 1. health / providers ==
  PASS GET /health ok
  PASS provider list has feijipan
== 2. /parse on a real public share (no passcode) ==
  PASS returns ok + a file list
  PASS files carry id/name/size
  PASS shareId echoed back
== 3. /link for a file in that share ==
  PASS returns a direct URL
  PASS returns request headers
  PASS download URL really serves bytes (HTTP 206)
== 4. passcode-protected share ==
  PASS correct passcode lists files
  PASS wrong passcode is a clear 422
  PASS missing passcode is a 422 too
== 5. error handling ==
  PASS unknown route -> 404
  PASS empty body -> 400
  PASS non-share URL -> 400
  PASS unsupported platform -> 422
== 6. binds loopback only ==
  PASS listening on 127.0.0.1:8788
----------------------------------------
passed 16, failed 0
```

> **One fixture was repointed in T20 and only that.** The "unsupported
> platform" case used `pan.baidu.com/s/1abc` as an example of an unwired
> platform; wiring the first batch made baidu *supported* — that URL now
> parses a real share. The fixture was repointed to 蓝奏云优享版
> (`ilanzou.com/s/...`), which genuinely has no share-parsing route, so the
> case still asserts `d['ok'] is False` with the same intent. All 16 items,
> all feijipan assertions unchanged.

`./selftest_accounts.sh [port]` (new in T20) covers the account closed loop
offline — no network needed, fresh temp state dir:

```
== 1. PUT upsert (cookie + token, multi-account labels) ==   4 PASS
== 2. GET /accounts (never leaks secret bodies) ==           3 PASS
== 3. DELETE one label, keep the rest ==                     2 PASS
== 4. export: plain v2 + encrypted v1 (app backup format) == 3 PASS
== 5. import round-trip with read-back verification ==       4 PASS
== 6. encrypted import + wrong password ==                   2 PASS
== 7. storage file discipline (0600 file / 0700 dirs) ==     2 PASS
----------------------------------------
passed 20, failed 0
```

## Backup format (app-compatible)

Accounts export/import **uses the Flutter app's own backup format**, so users
can move accounts between the app and the fnOS service in both directions
without a converter:

| | export (no password) | export (password) |
|---|---|---|
| envelope | `asterlink-backup-v2` (plain JSON, sha256 integrity) | `asterlink-backup-v1` (PBKDF2-HmacSHA1 210k → AES-GCM-128) |
| readable | yes | no (JSON envelope, `data` is base64) |

Payload: the app's legacy full-backup shape restricted to accounts
(`credentials`, `cloudAccounts`, `activeCloudAccounts`, `secrets`), with
`package: com.asterlink.app` / `schema: 1`. The app's restore path accepts it;
the app's classified backups (`classifiedVersion: 1`) import here too.

**How compatibility is achieved without importing `lib/data/backup.dart`**:
that file's import closure reaches `dart:ui` / `file_selector` / `pinyin` and
cannot compile headless, so `bin/account_backup.dart` carries a **verbatim
copy of the three envelope functions** (lines 24–126 of wenxi 2.4.5's
`backup.dart`, kept in sync by comment anchor). Those functions only depend on
`core/crypto_box.dart` (the same pointycastle AES-GCM/PBKDF2 the app runs), so
the bytes are interchangeable.

Cross-verified independently: `tool/backup_interop_check.py` re-implements the
format spec with python-cryptography (no Dart involved) and checks both export
envelopes — v2 sha256 integrity, v1 AES-GCM decryption, and the app restore
contract's constraints (id pattern `^[a-zA-Z0-9_-]+$`, `fields` maps,
non-dangling `activeCloudAccounts`). `ALL INTEROP CHECKS PASSED`.

Differences from a full app backup, by design: accounts only — no settings,
favorites, playback history or downloads. Per-account secrets are limited to
the app's `backupSecretKeys` set (`pan123.*`, `xunlei.*`); anything else the
app would not restore anyway. The `wenxi-accounts-v1` minimal shape is a
hand-editable import convenience only (not produced by export).

Account credentials saved through `PUT /accounts/{platform}` are normalized
into the upstream `Credential.fields` conventions at write time
(`cookie` → `primary`+`cookie`; `token` → `WebTokens.fields()`, platform
quirks included — e.g. a bare token becomes `refreshToken` for aliyun/wopan),
so they survive an export→app-import round trip as ordinary logins.

## Layout

```
parser/
  bin/server.dart              HTTP service (the deliverable)
  bin/account_store.dart       file-backed CredentialStore (0600/0700, multi-account)
  bin/account_backup.dart      app-format export/import codec + import merge
  bin/all_providers.dart       GENERATED compile harness: imports all 50 providers
  lib/                         verbatim copy of upstream wenxi/lib/ (no edits)
  vendor/flutter/              package:flutter stand-in
  vendor/flutter_secure_storage/ package:flutter_secure_storage stand-in
  tool/gen_all_providers.py    regenerates bin/all_providers.dart
  tool/provider_audit.py       regenerates the portability table above
  tool/backup_interop_check.py independent (python) backup-format cross-check
  selftest.sh                  end-to-end parse/link verification (live)
  selftest_accounts.sh         account API closed loop (offline)
```

`lib/` is a copy, not a symlink, deliberately: it must stay untouched so it can
be re-synced from upstream mechanically. After an upstream bump, re-copy `lib/`
and re-run `dart compile exe bin/all_providers.dart` — that is the whole
rebase procedure. The only upstream-source exception is the three envelope
functions copied into `bin/account_backup.dart` (see
[Backup format](#backup-format-app-compatible)); if upstream bumps the backup
format version, re-sync that copy too.

## Known gaps

- **Personal cloud browsing is not implemented** (`personal: not_implemented`
  for every provider): this service parses *share* links only. The account
  store is ready for it (that is what `CredentialStore.credential()` is for),
  but `/parse` is share-semantics.
- **GitHub listing semantics differ** (repo/Release, not 网盘 files) and its
  live route is untested on this machine (api.github.com unreachable from the
  build host — direct and proxied both answered 404). 08 §6 already flags
  GitHub as needing separate front-end presentation (M2-11).
- **Direct links for several platforms need an account** (baidu/quark/wopan/
  xunlei listings vs downloads — see the smoke table). The service returns
  `reason: need_login`; a stored real credential upgrades these paths without
  code changes.
- **One active account per platform.** The upstream `Vault` model supports
  switching "current" account per zone; this store keeps multiple accounts per
  platform (by `label`) and resolves `credential()` to the active one. A
  per-request account selector would be the next step if the UI needs it.
- **No session cache.** `/link` re-lists the share to validate membership. For
  a 60-file directory that is one extra upstream round trip; a session cache
  keyed by `shareId` is the obvious next optimisation.
- **`/link` subdirectory search is bounded** (50 dirs / 5000 entries) when no
  `parentId` is supplied; deeper trees should pass `parentId`.
- **No auth.** Loopback + reverse proxy is assumed, not implemented.
- **No rate limiting.** Feijipan applies UA-based blocking; upstream rotates
  the browser UA pool on 403 and that logic is preserved, but a public
  deployment needs its own limits.
- **`chmod` must exist on the host** for account writes (0600/0700
  enforcement fails loudly otherwise — same policy as
  `vendor/flutter_secure_storage`).
