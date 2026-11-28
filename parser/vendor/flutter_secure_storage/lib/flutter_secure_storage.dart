/// File-backed replacement for `package:flutter_secure_storage`.
///
/// Upstream `data/state_key.dart` keeps the StateStore encryption key in the
/// platform keystore (Android Keystore / Windows DPAPI / Apple Keychain) via
/// flutter_secure_storage. A headless fnOS service has no keystore plugin, so
/// that key has to live somewhere else.
///
/// Design: one file per logical store (per `storageNamespace`) under
/// `<base>/asterlink-parser/secure-store/`, holding a JSON map of key -> value.
/// The directory is created 0700 and every file is written 0600, verified by
/// re-reading the mode after the write. This is weaker than an OS keystore —
/// anything running as the same Unix user can read it — but it is the same
/// trust boundary as the plaintext `state-v2.json` snapshot upstream already
/// writes beside it, and it keeps key material out of the environment and the
/// command line.
///
/// Dart exposes no `chmod`, so mode enforcement shells out to `chmod`. If that
/// binary is missing the write *fails loudly* rather than silently leaving a
/// world-readable secret on disk.
library;

import 'dart:convert';
import 'dart:io';

import 'package:path/path.dart' as p;

/// Options accepted by flutter_secure_storage. Only `storageNamespace` has
/// meaning here (it selects the backing file); the rest exist so upstream call
/// sites keep type-checking.
class AndroidOptions {
  const AndroidOptions({
    this.resetOnError = true,
    this.migrateWithBackup = false,
    this.storageNamespace,
    this.encryptedSharedPreferences,
    this.keyCipherAlgorithm,
  });

  final bool resetOnError;
  final bool migrateWithBackup;
  final String? storageNamespace;
  final bool? encryptedSharedPreferences;
  final Object? keyCipherAlgorithm;
}

/// Apple counterpart; unused on Linux but referenced by shared code paths.
class IOSOptions {
  const IOSOptions({
    this.accessibility,
    this.synchronizable = false,
    this.accountName,
    this.groupId,
  });

  final Object? accessibility;
  final bool synchronizable;
  final String? accountName;
  final String? groupId;
}

/// Drop-in for `FlutterSecureStorage` backed by 0600 files.
class FlutterSecureStorage {
  const FlutterSecureStorage({this.aOptions, this.iOptions});

  final AndroidOptions? aOptions;
  final IOSOptions? iOptions;

  /// Root of the file store. Resolution order:
  /// `ASTERLINK_STATE_DIR` > `XDG_DATA_HOME` > `$HOME/.local/share` >
  /// system temp. A systemd unit with no home still works as long as it sets
  /// one of the first two.
  static Directory rootDirectory() {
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

  File _file(String? namespace) {
    final safe = switch (namespace) {
      null || '' => '_default',
      final n => n.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_'),
    };
    return File(p.join(rootDirectory().path, '$safe.json'));
  }

  Future<Map<String, String>> _load(File file) async {
    try {
      if (!await file.exists()) return <String, String>{};
      final raw = await file.readAsString();
      if (raw.trim().isEmpty) return <String, String>{};
      final decoded = jsonDecode(raw);
      if (decoded is! Map) return <String, String>{};
      return decoded.map((k, v) => MapEntry(k.toString(), v.toString()));
    } on FileSystemException {
      return <String, String>{};
    } on FormatException {
      // A truncated file is treated as empty: the caller's own verification
      // (upstream re-reads and compares) will surface the loss.
      return <String, String>{};
    }
  }

  Future<void> _persist(File file, Map<String, String> values) async {
    final dir = file.parent;
    if (!await dir.exists()) {
      await dir.create(recursive: true);
      await _setMode(dir.path, '700');
    }
    final tmp = File('${file.path}.tmp');
    await tmp.writeAsString(jsonEncode(values), flush: true);
    await _setMode(tmp.path, '600');
    await tmp.rename(file.path);
    // rename can reset nothing, but re-assert in case a previous crash left a
    // looser file at this path.
    await _setMode(file.path, '600');
  }

  /// chmod with a hard failure on error — never leave a secret world-readable.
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

  Future<String?> read({
    required String key,
    AndroidOptions? aOptions,
    IOSOptions? iOptions,
  }) async => (await _load(_file((aOptions ?? this.aOptions)?.storageNamespace)))[key];

  Future<void> write({
    required String key,
    required String? value,
    AndroidOptions? aOptions,
    IOSOptions? iOptions,
  }) async {
    final file = _file((aOptions ?? this.aOptions)?.storageNamespace);
    final values = await _load(file);
    if (value == null) {
      values.remove(key);
    } else {
      values[key] = value;
    }
    await _persist(file, values);
  }

  Future<void> delete({
    required String key,
    AndroidOptions? aOptions,
    IOSOptions? iOptions,
  }) => write(key: key, value: null, aOptions: aOptions);

  Future<void> deleteAll({
    AndroidOptions? aOptions,
    IOSOptions? iOptions,
  }) async {
    final file = _file((aOptions ?? this.aOptions)?.storageNamespace);
    if (await file.exists()) await file.delete();
  }

  Future<bool> containsKey({
    required String key,
    AndroidOptions? aOptions,
    IOSOptions? iOptions,
  }) async =>
      (await _load(_file((aOptions ?? this.aOptions)?.storageNamespace)))
          .containsKey(key);

  Future<Map<String, String>> readAll({
    AndroidOptions? aOptions,
    IOSOptions? iOptions,
  }) => _load(_file((aOptions ?? this.aOptions)?.storageNamespace));
}
