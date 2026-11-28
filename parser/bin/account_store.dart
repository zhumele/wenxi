/// File-backed multi-account `CredentialStore` for the headless parser service.
///
/// Replaces T8's `_NoAccounts` stub. Design constraints:
///
///  * **0600 files / 0700 directories**, enforced by shelling out to `chmod`
///    and failing the write loudly when `chmod` is unavailable — the same
///    discipline as `vendor/flutter_secure_storage` (T8). Dart has no chmod.
///  * **Multi-platform, multi-account**, accounts distinguished by `label`
///    (the API contract's account key: PUT/DELETE/GET all address a
///    `(platform, label)` pair).
///  * Implements the upstream `CredentialStore` interface
///    (`lib/data/state_store.dart`) with the same semantics as upstream's
///    `Vault`, so providers (token rotation via `replaceCredential`,
///    account-scoped secrets via `putSecretForCredential`, …) behave
///    identically. `Vault` supports several accounts per platform with a
///    zone-scoped "current" account; this store keeps the same document model
///    but resolves "current" to the platform's **active** label.
///
/// Persistence follows `StateStore`'s crash-safe pattern: write `.tmp`,
/// **read it back and verify**, keep the previous file as `.bak`, then
/// atomically `rename` into place.
library;

import 'dart:convert';
import 'dart:io';

import 'package:collection/collection.dart';
import 'package:path/path.dart' as p;

import 'package:asterlink_parser/core/json.dart';
import 'package:asterlink_parser/data/state_store.dart';
import 'package:asterlink_parser/domain/models.dart';

/// One saved account: a credential plus per-account secrets and an optional
/// operator note (from the API's `note` field).
class AccountRecord {
  AccountRecord({
    required this.label,
    required this.credential,
    this.note = '',
    Map<String, String>? secrets,
  }) : secrets = Map.unmodifiable(secrets ?? const {});

  final String label;
  final Credential credential;
  final String note;
  final Map<String, String> secrets;

  Json toJson() => {
    'label': label,
    'credential': credential.toJson(),
    'note': note,
    'secrets': secrets,
  };

  factory AccountRecord.fromJson(Json j) {
    final credential = Credential.fromJson(j.obj('credential'));
    final label = j.str('label').ifEmpty(credential.label).trim();
    require(label.isNotEmpty, '账号标签无效');
    return AccountRecord(
      label: label,
      credential: credential,
      note: j.str('note'),
      secrets: strings(j['secrets']),
    );
  }
}

/// A record with its owning platform and active flag — what GET /accounts
/// reports (minus the secret material).
class AccountEntry {
  const AccountEntry(this.platform, this.record, {required this.active});

  final CloudPlatform platform;
  final AccountRecord record;
  final bool active;

  Json summary() => {
    'platform': platform.key,
    'label': record.label,
    'hasCredential': record.credential.fields.isNotEmpty,
    'updatedAt': record.credential.updatedAt,
    if (record.note.isNotEmpty) 'note': record.note,
    'active': active,
  };
}

/// CredentialStore backed by a single 0600 JSON document.
///
/// Document shape (`accounts.json`):
/// ```json
/// {
///   "schema": 1,
///   "accounts":  { "<PlatformKey>": { "<label>": {record...} } },
///   "active":    { "<PlatformKey>": "<label>" },
///   "secrets":   { "<global key>": "value" }
/// }
/// ```
class FileCredentialStore implements CredentialStore {
  FileCredentialStore({Directory? root, File? file})
    : file =
          file ??
          File(
            p.join(
              (root ?? defaultRoot()).path,
              'accounts.json',
            ),
          );

  /// Same resolution order as `vendor/flutter_secure_storage`:
  /// `ASTERLINK_STATE_DIR` > `XDG_DATA_HOME` > `$HOME/.local/share` >
  /// system temp. The fpk launcher exports XDG_DATA_HOME=$TRIM_PKGVAR/.local/share,
  /// so the accounts land in the app's persistent data directory.
  static Directory defaultRoot() {
    final env = Platform.environment;
    final override = env['ASTERLINK_STATE_DIR'];
    final String base;
    if (override != null && override.isNotEmpty) {
      base = override;
    } else {
      final xdg = env['XDG_DATA_HOME'];
      final home = env['HOME'];
      base = (xdg != null && xdg.isNotEmpty)
          ? xdg
          : (home != null && home.isNotEmpty)
          ? p.join(home, '.local', 'share')
          : Directory.systemTemp.path;
    }
    return Directory(p.join(base, 'asterlink-parser', 'secure-store'));
  }

  final File file;
  final _gate = AsyncGate();
  Json _doc = {'schema': 1, 'accounts': {}, 'active': {}, 'secrets': {}};

  /// Load the document from disk. A corrupt main file falls back to the `.bak`
  /// sibling (and rewrites the main file from it); if neither parses the
  /// service refuses to start rather than silently dropping credentials.
  Future<void> load() async {
    final candidates = [file, File('${file.path}.bak')];
    Object? firstError;
    for (final candidate in candidates) {
      if (!await candidate.exists()) continue;
      try {
        final decoded = jsonDecode(await candidate.readAsString());
        if (decoded is! Map) {
          throw const FormatException('账号文件不是 JSON 对象');
        }
        _doc = _normalize(asJson(decoded));
        if (!identical(candidate, file)) {
          stderr.writeln(
            'account store: ${file.path} unreadable, restored from ${candidate.path}',
          );
          await _persist(_doc);
        }
        return;
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError != null) {
      throw AppException(
        '账号文件已损坏且没有可用备份（${file.path}）：$firstError。'
        '请从备份导入，或删除该文件后重新录入账号。',
      );
    }
    // No file yet: keep the empty in-memory document; the first write creates
    // the directory and file with the right modes.
  }

  static Json _normalize(Json raw) {
    final accounts = <String, dynamic>{};
    for (final entry in raw.obj('accounts').entries) {
      final platform = CloudPlatform.fromKey(entry.key);
      if (platform == null) continue;
      final records = <String, dynamic>{};
      for (final item in asJson(entry.value).entries) {
        final record = AccountRecord.fromJson(asJson(item.value));
        records[record.label] = record.toJson();
      }
      if (records.isNotEmpty) accounts[platform.key] = records;
    }
    final active = <String, dynamic>{};
    for (final entry in raw.obj('active').entries) {
      final platform = CloudPlatform.fromKey(entry.key);
      final label = entry.value?.toString() ?? '';
      if (platform == null || label.isEmpty) continue;
      if (asJson(accounts[platform.key]).containsKey(label)) {
        active[platform.key] = label;
      }
    }
    return {
      'schema': 1,
      'accounts': accounts,
      'active': active,
      'secrets': strings(raw['secrets']),
    };
  }

  // ---------------------------------------------------------------- reads

  Json get _accounts => _doc.obj('accounts');
  Json get _active => _doc.obj('active');
  Json get _secrets => _doc.obj('secrets');

  Json _platformRecords(CloudPlatform platform) =>
      asJson(_accounts[platform.key]);

  String? _activeLabel(CloudPlatform platform) {
    final label = _active[platform.key]?.toString() ?? '';
    if (label.isNotEmpty && _platformRecords(platform).containsKey(label)) {
      return label;
    }
    // An active pointer must never dangle: fall back to the first record.
    return _platformRecords(platform).keys.firstOrNull;
  }

  AccountRecord? _record(CloudPlatform platform, String label) {
    final value = _platformRecords(platform)[label];
    return value == null ? null : AccountRecord.fromJson(asJson(value));
  }

  /// All saved accounts in stable (platform, insertion) order.
  List<AccountEntry> entries() => [
    for (final entry in _accounts.entries)
      if (CloudPlatform.fromKey(entry.key) case final platform?)
        for (final item in asJson(entry.value).entries)
          AccountEntry(
            platform,
            AccountRecord.fromJson(asJson(item.value)),
            active: _activeLabel(platform) == item.key,
          ),
  ];

  /// The active account for [platform] — what `credential()` resolves.
  String? activeLabel(CloudPlatform platform) => _activeLabel(platform);

  /// Global (non account-scoped) secrets, for backup export.
  Map<String, String> get globalSecrets => Map.of(strings(_secrets));

  // ------------------------------------------------- CredentialStore API

  @override
  Credential? credential(CloudPlatform platform) {
    final label = _activeLabel(platform);
    return label == null ? null : _record(platform, label)?.credential;
  }

  @override
  String? secret(String key) {
    final platform = CloudPlatform.values
        .where((p) => Vault.accountSecret(p, key))
        .firstOrNull;
    if (platform == null) return _secrets[key]?.toString();
    final label = _activeLabel(platform);
    return label == null
        ? _secrets[key]?.toString()
        : _record(platform, label)?.secrets[key];
  }

  @override
  Future<void> putCredential(
    CloudPlatform platform,
    Credential credential,
  ) => _change((doc) {
    final label = _activeLabel(platform) ?? _labelFrom(credential.label);
    _writeRecord(
      doc,
      platform,
      label,
      _record(platform, label) ?? AccountRecord(label: label, credential: credential),
      credential: credential,
      activate: _activeLabel(platform) == null,
    );
  });

  @override
  Future<bool> replaceCredential(
    CloudPlatform platform,
    Credential? expected,
    Credential replacement, {
    bool Function()? canCommit,
  }) => _change((doc) {
    if (canCommit != null && !canCommit()) return false;
    final label = _activeLabel(platform);
    final current = label == null ? null : _record(platform, label)?.credential;
    if (expected == null ? current != null : !expected.sameAs(current)) {
      return false;
    }
    final target = label ?? _labelFrom(replacement.label);
    final existing = _record(platform, target);
    final secrets = {...?existing?.secrets};
    // Same special case as upstream Vault.replaceCredential: a 123 token
    // rotation invalidates the cached access token.
    if (platform == CloudPlatform.pan123) secrets.remove('pan123.access_token');
    _writeRecord(
      doc,
      platform,
      target,
      AccountRecord(
        label: target,
        credential: replacement,
        note: existing?.note ?? '',
        secrets: secrets,
      ),
      activate: label == null,
    );
    return true;
  });

  @override
  Future<bool> putSecretForCredential(
    CloudPlatform platform,
    Credential expected,
    String key,
    String value,
  ) => _change((doc) {
    final label = _activeLabel(platform);
    if (label == null) return false;
    final current = _record(platform, label)?.credential;
    if (current == null || !expected.sameAs(current)) return false;
    final record = _record(platform, label)!;
    _writeRecord(
      doc,
      platform,
      label,
      AccountRecord(
        label: label,
        credential: record.credential,
        note: record.note,
        secrets: {...record.secrets, key: value},
      ),
    );
    return true;
  });

  @override
  Future<void> removeCredential(CloudPlatform platform) =>
      remove(platform, label: _activeLabel(platform));

  @override
  Future<void> putSecret(String key, String value) => _change((doc) {
    _putSecret(doc, key, value);
  });

  @override
  Future<void> removeSecret(String key) => _change((doc) {
    _putSecret(doc, key, null);
  });

  // --------------------------------------------- management API (HTTP)

  /// Upsert one `(platform, label)` account. A brand-new platform's first
  /// account becomes active unless `activate` says otherwise.
  Future<void> upsert({
    required CloudPlatform platform,
    required String label,
    required Credential credential,
    String note = '',
    bool? activate,
  }) => _change((doc) {
    final existing = _record(platform, label);
    _writeRecord(
      doc,
      platform,
      label,
      AccountRecord(
        label: label,
        credential: credential,
        note: note,
        secrets: {...?existing?.secrets},
      ),
      activate: activate ??
          (_activeLabel(platform) == null || _activeLabel(platform) == label),
    );
  });

  /// Remove one account, or every account of the platform when `label` is
  /// null. Returns how many records were removed.
  Future<int> remove(CloudPlatform platform, {String? label}) =>
      _change((doc) {
        final all = _mutMap(doc, 'accounts');
        final records = _mutMap(all, platform.key);
        final labels = label == null
            ? records.keys.toList()
            : (records.containsKey(label) ? [label] : <String>[]);
        for (final item in labels) {
          records.remove(item);
        }
        if (records.isEmpty) {
          all.remove(platform.key);
          _mutMap(doc, 'active').remove(platform.key);
        } else {
          final active = _mutMap(doc, 'active');
          if (label == null || active[platform.key]?.toString() == label) {
            active[platform.key] = records.keys.first;
          }
        }
        return labels.length;
      });

  /// Replace the whole document (import). The caller has already merged and
  /// validated; this persists and read-back-verifies.
  Future<void> replaceAll(Json document) => _change((doc) {
    final normalized = _normalize(document);
    doc
      ..['accounts'] = normalized['accounts']
      ..['active'] = normalized['active']
      ..['secrets'] = normalized['secrets'];
  });

  // ----------------------------------------------------------- internals

  static String _labelFrom(String credentialLabel) {
    final label = credentialLabel.trim();
    return label.isEmpty ? 'default' : (label.length <= 64 ? label : label.substring(0, 64));
  }

  /// Mutable access to a nested map **by reference**. `Json.obj()` returns a
  /// shallow copy, so writes through it would be silently lost — mutation
  /// paths must go through here instead.
  static Json _mutMap(Json parent, String key) {
    final value = parent[key];
    if (value is Json) return value;
    final fresh = <String, dynamic>{};
    parent[key] = fresh;
    return fresh;
  }

  void _putSecret(Json doc, String key, String? value) {
    final platform = CloudPlatform.values
        .where((p) => Vault.accountSecret(p, key))
        .firstOrNull;
    final label = platform == null ? null : _activeLabel(platform);
    if (platform == null || label == null) {
      // Mirrors Vault._putSecretDraft: without an owning account the value
      // lives in the global map.
      final secrets = _mutMap(doc, 'secrets');
      secrets.remove(key);
      if (value != null) secrets[key] = value;
      return;
    }
    final record = _record(platform, label)!;
    final secrets = {...record.secrets}..remove(key);
    if (value != null) secrets[key] = value;
    _writeRecord(
      doc,
      platform,
      label,
      AccountRecord(
        label: label,
        credential: record.credential,
        note: record.note,
        secrets: secrets,
      ),
    );
  }

  void _writeRecord(
    Json doc,
    CloudPlatform platform,
    String label,
    AccountRecord record, {
    Credential? credential,
    bool activate = false,
  }) {
    require(label.trim().isNotEmpty && label.length <= 64, '账号标签无效');
    final records = _mutMap(_mutMap(doc, 'accounts'), platform.key);
    records[label] = AccountRecord(
      label: label,
      credential: credential ?? record.credential,
      note: record.note,
      secrets: record.secrets,
    ).toJson();
    if (activate) _mutMap(doc, 'active')[platform.key] = label;
  }

  /// Serialize mutations: build a draft, apply, persist (with read-back
  /// verification), then swap the in-memory document. A failed persist keeps
  /// the previous document untouched.
  Future<T> _change<T>(T Function(Json doc) mutate) => _gate.run(() async {
    final draft = asJson(jsonDecode(jsonEncode(_doc)));
    final result = mutate(draft);
    final normalized = _normalize(draft);
    await _persist(normalized);
    _doc = normalized;
    return result;
  });

  /// Crash-safe write with the StateStore pattern: `.tmp` → chmod 0600 →
  /// **read back and verify** → previous file to `.bak` → atomic rename.
  Future<void> _persist(Json doc) async {
    final target = file;
    final dir = target.parent;
    if (!await dir.exists()) {
      await dir.create(recursive: true);
      await _setMode(dir.path, '700');
      // Tighten the wrapper directory too — the whole tree holds secrets.
      final parent = dir.parent;
      if (await parent.exists()) await _setMode(parent.path, '700');
    }
    final payload = jsonEncode(doc);
    final tmp = File('${target.path}.tmp');
    await tmp.writeAsString(payload, flush: true);
    await _setMode(tmp.path, '600');
    // Read-back verification: the bytes on disk must decode to exactly the
    // document we intended to store (StateStore does the same before rename).
    final readBack = jsonDecode(await tmp.readAsString());
    if (!const DeepCollectionEquality().equals(readBack, jsonDecode(payload))) {
      await tmp.delete();
      throw FileSystemException(
        'account store read-back verification failed, refusing to replace',
        target.path,
      );
    }
    if (await target.exists()) {
      final backup = File('${target.path}.bak');
      await target.rename(backup.path);
      await _setMode(backup.path, '600');
    }
    await tmp.rename(target.path);
    await _setMode(target.path, '600');
  }

  /// chmod with a hard failure on error — never leave a secret world-readable
  /// (identical policy to vendor/flutter_secure_storage).
  static Future<void> _setMode(String path, String mode) async {
    if (Platform.isWindows) return;
    final ProcessResult result;
    try {
      result = await Process.run('chmod', [mode, path]);
    } on ProcessException catch (error) {
      throw FileSystemException(
        'chmod unavailable, refusing to store secrets unsecured: ${error.message}',
        path,
      );
    }
    if (result.exitCode != 0) {
      throw FileSystemException(
        'chmod $mode failed: ${result.stderr}'.trim(),
        path,
      );
    }
  }
}
