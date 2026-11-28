/// Account export/import in the **App's backup format** (文析助手 / AsterLink).
///
/// Goal: a user can move accounts between the Flutter app and the fnOS
/// service in both directions without a converter. The envelope code below is
/// a **verbatim copy** of the app's `lib/data/backup.dart` (encodePlainBackup /
/// encryptBackup / decryptBackup, lines 24–126 in wenxi 2.4.5) because that
/// file's import closure reaches `dart:ui` / `file_selector` / `pinyin` and
/// cannot compile headless. The copied functions themselves only depend on
/// `core/crypto_box.dart` (AES-GCM + PBKDF2 via pointycastle) and
/// `package:crypto` — the same primitives the app runs, so the bytes are
/// interchangeable with the app's.
///
/// Formats (all JSON text):
///  * `asterlink-backup-v2` — plain envelope, sha256 integrity over the
///    payload. Produced when the export has no password.
///  * `asterlink-backup-v1` (also accepted: `wenxi-backup-v1`) — password
///    encrypted: PBKDF2-HmacSHA1(password, salt, 210000) → AES-GCM-128
///    (`CryptoBox.seal`). Produced when a password is given.
///
/// Payload shapes accepted on import:
///  * the app's **legacy full backup** (`credentials` / `cloudAccounts` /
///    `activeCloudAccounts` / `secrets`) — what this codec exports;
///  * the app's **classified backup** (`classifiedVersion: 1`, accounts under
///    `categories.accounts`);
///  * a bare payload object with either of the above shapes (no envelope);
///  * `wenxi-accounts-v1` — a minimal hand-editable shape:
///    `{format, accounts: [{platform, label, type, value, note}]}`.
///
/// Differences from the app's backup, by design: this codec only carries
/// **accounts and their secrets** — no settings, favorites, playback history
/// or downloads, and account secrets are limited to the app's own
/// `backupSecretKeys` set (anything else would not restore in the app anyway).
library;

import 'dart:convert';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';

import 'package:asterlink_parser/core/crypto_box.dart';
import 'package:asterlink_parser/core/json.dart';
import 'package:asterlink_parser/data/state_store.dart';
import 'package:asterlink_parser/domain/models.dart';
import 'package:asterlink_parser/domain/web_tokens.dart';

import 'account_store.dart';

/// Keys the app's backup carries per account / globally (verbatim from
/// `lib/data/backup.dart`; imported here because that file is not headless).
const backupSecretKeys = {
  'pan123.login_uuid',
  'pan123.access_token',
  'xunlei.device_id',
  'xunlei.peer_id',
  'xunlei.device_sign',
};

// ---------------------------------------------------------------------------
// Verbatim copies of the app's envelope codec (wenxi/lib/data/backup.dart).
// Keep in sync with upstream when the backup format version changes.
// ---------------------------------------------------------------------------

Uint8List encodePlainBackup(Json payload) => Uint8List.fromList(
  utf8.encode(
    const JsonEncoder.withIndent('  ').convert({
      'format': 'asterlink-backup-v2',
      'sha256': sha256.convert(utf8.encode(jsonEncode(payload))).toString(),
      'data': payload,
    }),
  ),
);

bool isPlainBackup(Uint8List bytes) {
  try {
    return asJson(jsonDecode(utf8.decode(bytes))).str('format') ==
        'asterlink-backup-v2';
  } catch (_) {
    return false;
  }
}

Uint8List encryptBackup((Json, String) input) {
  final salt = CryptoBox.random(16);
  final actualKey = CryptoBox.derive(input.$2, salt, 210000);
  try {
    final packed = CryptoBox.seal(actualKey, utf8.encode(jsonEncode(input.$1)));
    return Uint8List.fromList(
      utf8.encode(
        const JsonEncoder.withIndent('  ').convert({
          'format': 'asterlink-backup-v1',
          'kdf': 'PBKDF2WithHmacSHA1',
          'iterations': 210000,
          'salt': base64Encode(salt),
          'iv': base64Encode(packed.sublist(0, 12)),
          'data': base64Encode(packed.sublist(12)),
        }),
      ),
    );
  } finally {
    actualKey.fillRange(0, actualKey.length, 0);
  }
}

Json decryptBackup((Uint8List, String) input) {
  require(input.$1.length <= 16 * 1024 * 1024, '备份文件过大');
  Json envelope;
  try {
    envelope = asJson(jsonDecode(utf8.decode(input.$1)));
  } catch (_) {
    throw const AppException('不是有效的文析助手备份文件');
  }
  if (envelope.str('format') == 'asterlink-backup-v2') {
    require(envelope['data'] is Map, '备份文件已损坏');
    final payload = envelope.obj('data');
    require(
      envelope.str('sha256') ==
          sha256.convert(utf8.encode(jsonEncode(payload))).toString(),
      '备份文件已损坏',
    );
    require(
      {'com.asterlink.app', 'com.wenxi.app'}.contains(payload.str('package')),
      '备份文件不属于当前应用',
    );
    require(payload.integer('schema', 1) == 1, '此备份版本暂不支持');
    return payload;
  }
  require(input.$2.length >= 6, '备份密码至少需要 6 位');
  require(
    {'asterlink-backup-v1', 'wenxi-backup-v1'}.contains(envelope.str('format')),
    '不是有效的文析助手备份文件',
  );
  require(
    envelope.str('kdf', 'PBKDF2WithHmacSHA1') == 'PBKDF2WithHmacSHA1',
    '不支持此备份的加密方式',
  );
  Uint8List salt, iv, encrypted;
  try {
    salt = base64Decode(envelope.str('salt'));
    iv = base64Decode(envelope.str('iv'));
    encrypted = base64Decode(envelope.str('data'));
  } catch (_) {
    throw const AppException('备份文件已损坏');
  }
  require(iv.length == 12 && encrypted.length >= 16, '备份文件已损坏');
  final key = CryptoBox.derive(
    input.$2,
    salt,
    envelope.integer('iterations', 210000),
  );
  try {
    Json payload;
    try {
      payload = asJson(
        jsonDecode(utf8.decode(CryptoBox.open(key, [...iv, ...encrypted]))),
      );
    } catch (_) {
      throw const AppException('备份密码错误或文件已损坏');
    }
    require(
      {'com.asterlink.app', 'com.wenxi.app'}.contains(payload.str('package')),
      '备份文件不属于当前应用',
    );
    require(payload.integer('schema', 1) == 1, '此备份版本暂不支持');
    return payload;
  } finally {
    key.fillRange(0, key.length, 0);
  }
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/// Deterministic account id for the app's `cloudAccounts` records. The app
/// validates `^[a-zA-Z0-9_-]{1,100}$` and dedupes on (platform, id); deriving
/// it from (platform, label) keeps repeated exports stable, so re-importing
/// updates instead of duplicating.
String backupAccountId(CloudPlatform platform, String label) {
  final digest = sha256.convert(utf8.encode('${platform.key}\x00$label'));
  final hex = digest.toString();
  return 'w${hex.substring(0, 32)}';
}

/// Build the app's legacy full-backup payload, restricted to accounts.
Json buildExportPayload(FileCredentialStore store) {
  final entries = store.entries();
  final activeIds = <String, String>{};
  final cloudAccounts = <Json>[];
  final legacyCredentials = <Json>[];
  for (final entry in entries) {
    final id = backupAccountId(entry.platform, entry.record.label);
    if (entry.active) {
      activeIds[entry.platform.key] = id;
      legacyCredentials.add({
        'platform': entry.platform.key,
        'credential': entry.record.credential.toJson(),
      });
    }
    cloudAccounts.add({
      'id': id,
      'platform': entry.platform.key,
      'name': entry.record.label,
      'nameIsCustom': true,
      'credential': entry.record.credential.toJson(),
      'secrets': {
        for (final secret in entry.record.secrets.entries)
          if (backupSecretKeys.contains(secret.key) &&
              Vault.accountSecret(entry.platform, secret.key))
            secret.key: secret.value,
      },
    });
  }
  return {
    'schema': 1,
    'package': 'com.asterlink.app',
    'createdAt': DateTime.now().millisecondsSinceEpoch,
    'credentials': legacyCredentials,
    'secrets': {
      for (final secret in store.globalSecrets.entries)
        if (backupSecretKeys.contains(secret.key)) secret.key: secret.value,
    },
    'cloudAccounts': cloudAccounts,
    'activeCloudAccounts': activeIds,
  };
}

/// Serialize the store to the app's backup format. Empty [password] produces
/// the plain `asterlink-backup-v2` envelope, a non-empty one the encrypted
/// `asterlink-backup-v1` envelope (password ≥ 6 chars, same rule as the app).
Uint8List exportAccounts(FileCredentialStore store, String password) {
  require(password.isEmpty || password.length >= 6, '备份密码至少需要 6 位');
  final payload = buildExportPayload(store);
  return password.isEmpty
      ? encodePlainBackup(payload)
      : encryptBackup((payload, password));
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

class ImportResult {
  const ImportResult(
    this.platform,
    this.status, {
    this.message = '',
    this.label = '',
  });

  /// Platform key, or empty for a file-level result row.
  final String platform;

  /// `imported` | `skipped` | `error`.
  final String status;
  final String message;

  /// Account label (additive detail for the UI; the contract row only pins
  /// platform/status/message).
  final String label;

  Json toJson() => {
    if (platform.isNotEmpty) 'platform': platform,
    'status': status,
    if (message.isNotEmpty) 'message': message,
    if (label.isNotEmpty) 'label': label,
  };
}

/// One account extracted from a backup, normalized to this store's model.
class ImportedAccount {
  ImportedAccount({
    required this.platform,
    required this.id,
    required this.label,
    required this.credential,
    required this.secrets,
  });

  final CloudPlatform platform;
  final String id;
  final String label;
  final Credential credential;
  final Map<String, String> secrets;
}

/// Everything an import needs, decoded and validated.
class ExtractedBackup {
  ExtractedBackup({
    required this.accounts,
    required this.active,
    required this.globalSecrets,
    required this.warnings,
  });

  final List<ImportedAccount> accounts;

  /// Platform key -> label of the account to mark active.
  final Map<String, String> active;
  final Map<String, String> globalSecrets;
  final List<ImportResult> warnings;
}

/// Normalize the API's `{type: "cookie"|"token", value}` credential into the
/// upstream `Credential.fields` conventions, so providers consume them
/// exactly like app-saved logins do.
Map<String, String> credentialFieldsFor(
  CloudPlatform platform,
  String type,
  String value,
) {
  if (type == 'cookie') {
    final cookie = value
        .trim()
        .replaceFirst(RegExp(r'^Cookie:', caseSensitive: false), '')
        .trim();
    // `primary` is the cookie for cookie-native providers (quark/uc/c139/…);
    // token-object platforms (WebTokens.supports) read field('cookie').
    return {'primary': cookie, 'cookie': cookie, 'authType': 'cookie'};
  }
  final parsed = WebTokens.fields(platform, value);
  if (parsed.isNotEmpty) {
    if (platform == CloudPlatform.c139) parsed['authorization'] = value.trim();
    return parsed;
  }
  // Bare token that WebTokens would not parse: store it verbatim.
  return {
    'primary': value.trim(),
    'accessToken': value.trim(),
    'authType': 'token',
    if (platform == CloudPlatform.c139) 'authorization': value.trim(),
  };
}

/// Split [raw] (an export file's content) into accounts, active selection and
/// global secrets. Handles every shape documented at the top of this file.
ExtractedBackup extractAccounts(String raw, String password) {
  final trimmed = raw.trim();
  require(trimmed.isNotEmpty, '导入内容为空');
  require(trimmed.length <= 16 * 1024 * 1024, '导入文件过大');
  Object? decoded;
  try {
    decoded = jsonDecode(trimmed);
  } catch (_) {
    throw const AppException('不是有效的 JSON 备份文件');
  }
  require(decoded is Map, '导入内容必须是 JSON 对象');
  final root = asJson(decoded);

  if (root.str('format') == 'wenxi-accounts-v1') {
    return _extractSimple(root);
  }

  Json payload;
  if (const {
    'asterlink-backup-v1',
    'wenxi-backup-v1',
    'asterlink-backup-v2',
  }.contains(root.str('format'))) {
    // Envelope: run the app's own decoder (password / sha256 verification).
    payload = decryptBackup((
      Uint8List.fromList(utf8.encode(trimmed)),
      password,
    ));
  } else {
    // Bare payload: accept the app's payload shapes without an envelope.
    payload = root;
    require(
      payload.containsKey('cloudAccounts') ||
          payload.containsKey('credentials') ||
          payload.containsKey('classifiedVersion'),
      '不是有效的账号备份内容',
    );
    require(
      {'com.asterlink.app', 'com.wenxi.app', ''}.contains(
        payload.str('package'),
      ),
      '备份文件不属于当前应用',
    );
    require(payload.integer('schema', 1) == 1, '此备份版本暂不支持');
  }

  final warnings = <ImportResult>[];
  Json accountsSection;
  if (payload.containsKey('classifiedVersion')) {
    require(
      payload.integer('classifiedVersion') == 1,
      '此分类备份版本暂不支持，请更新应用',
    );
    accountsSection = payload.obj('categories').obj('accounts');
    require(accountsSection.containsKey('cloudAccounts'), '备份中没有账号分类');
  } else {
    accountsSection = payload;
  }

  final accounts = <ImportedAccount>[];
  final byKey = <String, ImportedAccount>{};
  final usedLabels = <String, Set<String>>{};
  void add(ImportedAccount record) {
    // Two accounts in one backup can normalize to the same label; keep both
    // by disambiguating the later ones. Collisions with accounts *already in
    // the store* are intentional replacements and handled at merge time.
    final used = usedLabels.putIfAbsent(record.platform.key, () => {});
    var label = record.label;
    if (!used.add(label)) {
      var index = 2;
      while (!used.add('$label ($index)')) {
        index++;
      }
      label = '$label ($index)';
    }
    final renamed = label == record.label
        ? record
        : ImportedAccount(
            platform: record.platform,
            id: record.id,
            label: label,
            credential: record.credential,
            secrets: record.secrets,
          );
    accounts.add(renamed);
    if (renamed.id.isNotEmpty) {
      byKey['${renamed.platform.key}/${renamed.id}'] = renamed;
    }
  }

  for (final item in accountsSection.list('cloudAccounts')) {
    final platform = CloudPlatform.fromKey(item.str('platform'));
    if (platform == null || !platform.requiresAccount) {
      warnings.add(
        ImportResult(item.str('platform'), 'skipped', message: '未知平台，已跳过'),
      );
      continue;
    }
    final credentialJson = item.obj('credential');
    require(
      credentialJson['fields'] is Map,
      '备份账号格式错误（${platform.key}）',
    );
    final credential = Credential.fromJson(credentialJson);
    require(credential.fields.isNotEmpty, '备份账号缺少凭据（${platform.key}）');
    final id = item.str('id');
    var label = item.boolean('nameIsCustom') ? item.str('name').trim() : '';
    if (label.isEmpty) label = credential.label.trim();
    if (label.isEmpty) label = id;
    if (label.isEmpty) label = 'default';
    if (label.length > 64) label = label.substring(0, 64);
    add(
      ImportedAccount(
        platform: platform,
        id: id,
        label: label,
        credential: credential,
        secrets: strings(item['secrets']),
      ),
    );
  }

  // The legacy single-account list (`credentials`): only used for platforms
  // that have no cloudAccounts record, mirroring the app's restore order.
  for (final item in payload.list('credentials')) {
    final platform = CloudPlatform.fromKey(item.str('platform'));
    if (platform == null || !platform.requiresAccount) continue;
    if (accounts.any((a) => a.platform == platform)) continue;
    final credentialJson = item.obj('credential');
    if (credentialJson['fields'] is! Map) continue;
    final credential = Credential.fromJson(credentialJson);
    if (credential.fields.isEmpty) continue;
    var label = credential.label.trim();
    if (label.isEmpty) label = 'default';
    if (label.length > 64) label = label.substring(0, 64);
    add(
      ImportedAccount(
        platform: platform,
        id: '',
        label: label,
        credential: credential,
        secrets: const {},
      ),
    );
  }

  // Resolve activeCloudAccounts (platform key -> record id) to labels.
  final active = <String, String>{};
  for (final selection in accountsSection.obj('activeCloudAccounts').entries) {
    final platform = CloudPlatform.fromKey(selection.key);
    final match = platform == null
        ? null
        : byKey['${platform.key}/${selection.value?.toString() ?? ''}'];
    if (match != null) active[platform!.key] = match.label;
  }

  return ExtractedBackup(
    accounts: accounts,
    active: active,
    globalSecrets: strings(payload['secrets']),
    warnings: warnings,
  );
}

ExtractedBackup _extractSimple(Json root) {
  final accounts = <ImportedAccount>[];
  final warnings = <ImportResult>[];
  final usedLabels = <String, Set<String>>{};
  for (final item in root.list('accounts')) {
    final platform = CloudPlatform.fromKey(item.str('platform'));
    if (platform == null || !platform.requiresAccount) {
      warnings.add(
        ImportResult(item.str('platform'), 'skipped', message: '未知平台，已跳过'),
      );
      continue;
    }
    final value = item.str('value');
    require(value.isNotEmpty, '账号凭据为空（${platform.key}）');
    var label = item.str('label').trim().ifEmpty('default');
    if (label.length > 64) label = label.substring(0, 64);
    final used = usedLabels.putIfAbsent(platform.key, () => {});
    if (!used.add(label)) {
      var index = 2;
      while (!used.add('$label ($index)')) {
        index++;
      }
      label = '$label ($index)';
    }
    accounts.add(
      ImportedAccount(
        platform: platform,
        id: '',
        label: label,
        credential: Credential(
          label,
          credentialFieldsFor(
            platform,
            item.str('type', 'cookie'),
            value,
          ),
        ),
        secrets: strings(item['secrets']),
      ),
    );
  }
  final active = <String, String>{};
  for (final account in accounts) {
    active.putIfAbsent(account.platform.key, () => account.label);
  }
  return ExtractedBackup(
    accounts: accounts,
    active: active,
    globalSecrets: strings(root['secrets']),
    warnings: warnings,
  );
}

/// Import [raw] into [store]: merge by (platform, label), then persist and
/// **read back-verify** each imported account before reporting it as imported
/// (same discipline as StateStore writes and the importer's own contract).
Future<List<ImportResult>> importAccounts(
  FileCredentialStore store,
  String raw,
  String password,
) async {
  final extracted = extractAccounts(raw, password);
  final existing = {
    for (final entry in store.entries())
      '${entry.platform.key}\x00${entry.record.label}': entry,
  };

  // Start from the current store content so untouched accounts survive.
  final document = {
    'schema': 1,
    'accounts': <String, dynamic>{},
    'active': <String, dynamic>{},
    'secrets': <String, dynamic>{},
  };
  for (final entry in store.entries()) {
    final records = (document['accounts'] as Json)[entry.platform.key] ??=
        <String, dynamic>{};
    (records as Json)[entry.record.label] = entry.record.toJson();
    if (entry.active) {
      (document['active'] as Json)[entry.platform.key] = entry.record.label;
    }
  }
  (document['secrets'] as Json).addAll(store.globalSecrets);

  final results = <ImportResult>[...extracted.warnings];
  final expected = <String, Map<String, String>>{};
  for (final account in extracted.accounts) {
    final key = '${account.platform.key}\x00${account.label}';
    final previous = existing[key];
    if (previous != null &&
        const _FieldEquality().equals(
          previous.record.credential.fields,
          account.credential.fields,
        ) &&
        previous.record.credential.updatedAt == account.credential.updatedAt) {
      results.add(
        ImportResult(
          account.platform.key,
          'skipped',
          message: '账号相同，未覆盖',
          label: account.label,
        ),
      );
      continue;
    }
    final records =
        ((document['accounts'] as Json)[account.platform.key] ??=
                <String, dynamic>{})
            as Json;
    records[account.label] = AccountRecord(
      label: account.label,
      credential: account.credential,
      secrets: account.secrets,
    ).toJson();
    expected[key] = account.credential.fields;
    results.add(
      ImportResult(
        account.platform.key,
        'imported',
        message: previous == null ? '已添加' : '已覆盖同名账号',
        label: account.label,
      ),
    );
  }
  for (final entry in extracted.active.entries) {
    final records = (document['accounts'] as Json)[entry.key];
    if (records is Json && records.containsKey(entry.value)) {
      (document['active'] as Json)[entry.key] = entry.value;
    }
  }
  (document['secrets'] as Json).addAll(extracted.globalSecrets);

  if (expected.isEmpty) return results;

  await store.replaceAll(document);

  // Read-back verification against the persisted file: every account reported
  // as `imported` must be present on disk with the exact fields we merged.
  final verify = FileCredentialStore(file: store.file);
  await verify.load();
  final onDisk = {
    for (final entry in verify.entries())
      '${entry.platform.key}\x00${entry.record.label}': entry,
  };
  final verified = <ImportResult>[];
  for (final result in results) {
    if (result.status != 'imported') {
      verified.add(result);
      continue;
    }
    final key = '${result.platform}\x00${result.label}';
    final saved = onDisk[key];
    final ok =
        saved != null &&
        const _FieldEquality().equals(saved.record.credential.fields, expected[key]);
    verified.add(
      ok
          ? result
          : ImportResult(
              result.platform,
              'error',
              message: '写入后读回校验失败，请重试',
              label: result.label,
            ),
    );
  }
  return verified;
}

/// Field-map equality without dragging DeepCollectionEquality into the
/// result shape.
class _FieldEquality {
  const _FieldEquality();

  bool equals(Map<String, String>? a, Map<String, String>? b) {
    if (a == null || b == null) return a == b;
    if (a.length != b.length) return false;
    return a.entries.every((e) => b[e.key] == e.value);
  }
}
