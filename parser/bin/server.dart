/// Headless HTTP parser service for AsterLink / 文析助手 share links.
///
/// Scope: milestone **M2** of the fnOS port. It exposes the upstream Dart
/// share-parsing logic over HTTP so an .fpk backend can call it without
/// shipping Flutter, and manages 网盘 accounts (file-backed, 0600) with
/// export/import in the app's backup format.
///
/// Routes:
///   GET    /health                          -> liveness + provider list
///   GET    /providers                       -> platforms this build can serve
///   POST   /parse  {url, passcode?, parentId?}         -> share file listing
///   POST   /link   {url, fileId, passcode?, parentId?} -> direct download URL
///   GET    /accounts                        -> saved accounts (no secrets)
///   PUT    /accounts/{platform}             -> upsert one account
///   DELETE /accounts/{platform}?label=      -> remove one / all accounts
///   GET    /accounts/export?password=       -> backup file (app format)
///   POST   /accounts/import {password?, data} -> restore + read-back verify
///
/// Binds 127.0.0.1 only. The fnOS package is expected to front this with its
/// own auth/reverse proxy: the service authenticates nobody and must never be
/// bound to a public interface.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:asterlink_parser/core/json.dart';
import 'package:asterlink_parser/data/cloud_browser_ua.dart';
import 'package:asterlink_parser/data/http.dart';
import 'package:asterlink_parser/data/http_retry.dart';
import 'package:asterlink_parser/data/providers/aliyun.dart';
import 'package:asterlink_parser/data/providers/baidu.dart';
import 'package:asterlink_parser/data/providers/c139.dart';
import 'package:asterlink_parser/data/providers/ctfile.dart';
import 'package:asterlink_parser/data/providers/feijipan.dart';
import 'package:asterlink_parser/data/providers/github.dart';
import 'package:asterlink_parser/data/providers/guangya.dart';
import 'package:asterlink_parser/data/providers/lanzou.dart';
import 'package:asterlink_parser/data/providers/pan115.dart';
import 'package:asterlink_parser/data/providers/pan123.dart';
import 'package:asterlink_parser/data/providers/pikpak.dart';
import 'package:asterlink_parser/data/providers/quark.dart';
import 'package:asterlink_parser/data/providers/tianyi.dart';
import 'package:asterlink_parser/data/providers/uc.dart';
import 'package:asterlink_parser/data/providers/wopan.dart';
import 'package:asterlink_parser/data/providers/xunlei.dart';
import 'package:asterlink_parser/data/providers/xunlei_protocol.dart';
import 'package:asterlink_parser/domain/auth.dart';
import 'package:asterlink_parser/domain/links.dart';
import 'package:asterlink_parser/domain/models.dart';

import 'account_backup.dart';
import 'account_store.dart';

const _host = '127.0.0.1';
const _defaultPort = 8788;

/// Everything the request handlers share. Connectors are constructed once,
/// like the app's `CloudRepository` does, so token-rotation state and UA
/// identity caches survive across requests.
class Services {
  Services(this.store)
    : transport = RetryingJsonHttp(DioJsonHttp()),
      identities = CloudBrowserUa(store);

  final FileCredentialStore store;
  final JsonHttp transport;
  final CloudBrowserUa identities;
  late final Map<CloudPlatform, CloudConnector> connectors = {
    for (final platform in CloudPlatform.values)
      if (_buildConnector(platform) case final connector?) platform: connector,
  };

  /// Per-platform browser identity, matching the app's `browserHttp()`.
  JsonHttp browser(CloudPlatform platform) =>
      BrowserUaJsonHttp(transport, identities, platform);

  /// The app passes `browser(...)` for platforms whose web endpoints are picky
  /// about User-Agent (ctfile/uc/pan123/xunlei/c139/tianyi/lanzou/guangya/
  /// wopan/pan115/aliyun/pikpak) and the plain transport for the rest.
  CloudConnector? _buildConnector(CloudPlatform platform) {
    final http = const {
      CloudPlatform.baidu,
      CloudPlatform.feijipan,
      CloudPlatform.github,
      CloudPlatform.quark,
    }.contains(platform)
        ? transport
        : browser(platform);
    switch (platform) {
      case CloudPlatform.feijipan:
        return FeijipanConnector(http, store);
      case CloudPlatform.aliyun:
        return AliyunConnector(http, store);
      case CloudPlatform.baidu:
        return BaiduConnector(http, store: store);
      case CloudPlatform.ctfile:
        return CtfileConnector(http);
      case CloudPlatform.github:
        return GitHubConnector(http);
      case CloudPlatform.guangya:
        return GuangyaConnector(http, store);
      case CloudPlatform.lanzou:
        return LanzouConnector(http);
      case CloudPlatform.pan115:
        return Pan115Connector(http);
      case CloudPlatform.pan123:
        return Pan123Connector(http, store);
      case CloudPlatform.quark:
        return QuarkConnector(http, store: store);
      case CloudPlatform.uc:
        return UcConnector(http, store: store);
      case CloudPlatform.tianyi:
        return TianyiConnector(http, store: store);
      case CloudPlatform.xunlei:
        return XunleiConnector(http, store, XunleiDevices(store));
      case CloudPlatform.c139:
        return C139Connector(http);
      case CloudPlatform.pikpak:
        return PikPakConnector(http, store);
      case CloudPlatform.wopan:
        return WopanConnector(http, store);
      // ilanzou / weiyun / webdav have no share-parsing route upstream.
      default:
        return null;
    }
  }

  CloudConnector connector(CloudPlatform platform) =>
      connectors[platform] ??
      (throw AppException('${platform.label}暂不支持分享解析，请在网盘页登录后浏览个人文件'));
}

Future<void> main(List<String> args) async {
  final port =
      int.tryParse(
        Platform.environment['ASTERLINK_PARSER_PORT'] ??
            (args.isNotEmpty ? args.first : ''),
      ) ??
      _defaultPort;

  final store = FileCredentialStore();
  try {
    await store.load();
  } catch (error) {
    stderr.writeln('asterlink-parser: refusing to start: $error');
    exit(2);
  }
  final services = Services(store);

  final server = await HttpServer.bind(_host, port);
  stdout.writeln(
    'asterlink-parser listening on http://$_host:${server.port} '
    '(pid $pid, dart ${Platform.version}, accounts: ${store.file.path})',
  );

  await for (final request in server) {
    unawaited(_dispatch(request, services));
  }
}

Future<void> _dispatch(HttpRequest request, Services services) async {
  final path = request.uri.path;
  try {
    switch (request.method) {
      case 'GET':
        switch (path) {
          case '/health':
            await _json(request, 200, {
              'ok': true,
              'service': 'asterlink-parser',
              'version': '0.2.0',
              'providers': _providers(),
            });
          case '/providers':
            await _json(request, 200, {
              'ok': true,
              'providers': _providers(),
            });
          case '/accounts':
            await _listAccounts(request, services);
          case '/accounts/export':
            await _exportAccounts(request, services);
          default:
            await _notFound(request, path);
        }
      case 'POST':
        switch (path) {
          case '/parse':
            await _parse(request, services);
          case '/link':
            await _link(request, services);
          case '/accounts/import':
            await _importAccounts(request, services);
          default:
            await _notFound(request, path);
        }
      case 'PUT':
        if (path.startsWith('/accounts/')) {
          await _putAccount(request, services, path);
        } else {
          await _notFound(request, path);
        }
      case 'DELETE':
        if (path.startsWith('/accounts/')) {
          await _deleteAccount(request, services, path);
        } else {
          await _notFound(request, path);
        }
      default:
        await _notFound(request, path);
    }
  } on FormatException catch (error) {
    await _json(request, 400, {
      'ok': false,
      'error': 'bad_request',
      'message': error.message,
    });
  } on AppException catch (error) {
    // Upstream's user-facing failures: expired share, wrong passcode, ...
    // `reason` is an additive machine-readable hint for the UI; `error` and
    // `message` keep their T8 meanings (selftest pins them).
    await _json(request, 422, {
      'ok': false,
      'error': 'parse_failed',
      'message': error.message,
      if (_reason(error) case final reason when reason.isNotEmpty)
        'reason': reason,
    });
  } catch (error, stack) {
    stderr.writeln('unhandled error on $path: $error\n$stack');
    await _json(request, 500, {
      'ok': false,
      'error': 'internal',
      'message': '$error',
    });
  }
}

/// Additive hint for the UI: what the user can do about this failure.
String _reason(AppException error) {
  if (error is AccountLoginRequired) return 'need_login';
  final message = error.message;
  if (message.contains('提取码')) return 'need_passcode';
  if (message.contains('验证')) return 'manual_verify';
  return '';
}

Future<void> _notFound(HttpRequest request, String path) =>
    _json(request, 404, {
      'ok': false,
      'error': 'not_found',
      'message': 'unknown route ${request.method} $path',
    });

/// Wired platforms. Feijipan is first (also the selftest's index-0 check).
/// `share` is what T8 reported; `requiresCredential` marks the four modules
/// whose openShare has credential-only routes (c139 口令 / pikpak / wopan
/// subdirectories; quark+uc share the CookieCloud login channel).
List<Map<String, Object?>> _providers() => [
  _provider(CloudPlatform.feijipan, share: 'anonymous'),
  _provider(CloudPlatform.aliyun, share: 'anonymous'),
  _provider(CloudPlatform.baidu, share: 'anonymous'),
  _provider(CloudPlatform.c139, share: 'requires_credential'),
  _provider(CloudPlatform.ctfile, share: 'anonymous'),
  _provider(CloudPlatform.github, share: 'anonymous'),
  _provider(CloudPlatform.guangya, share: 'anonymous'),
  _provider(CloudPlatform.lanzou, share: 'anonymous'),
  _provider(CloudPlatform.pan115, share: 'anonymous'),
  _provider(CloudPlatform.pan123, share: 'anonymous'),
  _provider(CloudPlatform.pikpak, share: 'requires_credential'),
  _provider(CloudPlatform.quark, share: 'anonymous'),
  _provider(CloudPlatform.tianyi, share: 'anonymous'),
  _provider(CloudPlatform.uc, share: 'anonymous'),
  _provider(CloudPlatform.wopan, share: 'requires_credential'),
  _provider(CloudPlatform.xunlei, share: 'anonymous'),
];

Map<String, Object?> _provider(
  CloudPlatform platform, {
  required String share,
}) => {
  'id': platform.key,
  'name': platform.label,
  'share': share,
  'personal': 'not_implemented',
  'requiresCredential': share != 'anonymous',
};

Future<Map<String, Object?>> _body(
  HttpRequest request, {
  int maxBytes = 64 * 1024,
}) async {
  final raw = await utf8.decoder.bind(request).join();
  if (raw.length > maxBytes) throw const FormatException('请求体过大');
  if (raw.trim().isEmpty) throw const FormatException('请求体为空');
  final decoded = jsonDecode(raw);
  if (decoded is! Map<String, Object?>) {
    throw const FormatException('请求体必须是 JSON 对象');
  }
  return decoded;
}

String _requireString(Map<String, Object?> body, String key) {
  final value = body[key];
  if (value is! String || value.trim().isEmpty) {
    throw FormatException('缺少字段 $key');
  }
  if (value.length > 4096) throw FormatException('字段 $key 过长');
  return value.trim();
}

/// A share that has been opened and is ready to list.
class _Share {
  _Share(this.connector, this.session, this.link);

  final CloudConnector connector;
  final BrowseSession session;
  final ParsedLink link;

  String get shareId => session.meta('shareId');
}

/// Body -> opened share session. Handles the "several links pasted" and
/// "caller supplied a passcode" cases. Accounts feed `openShare` exactly like
/// the app does: optional enrichment (e.g. c139 口令解析), never a hard
/// requirement for anonymous shares.
Future<_Share> _openShare(Map<String, Object?> body, Services services) async {
  final url = _requireString(body, 'url');
  final passcode = (body['passcode'] as String?)?.trim() ?? '';

  final links = LinkParser.parse(url);
  if (links.isEmpty) {
    throw const FormatException('没有在文本中找到可识别的网盘分享链接');
  }
  // Prefer a cloud share when the caller pasted several links.
  final link = links.firstWhere(
    (l) => l.kind == LinkKind.cloudShare,
    orElse: () => links.first,
  );
  if (link.kind != LinkKind.cloudShare) {
    throw const FormatException('该链接不是网盘分享链接');
  }
  final platform = link.platform;
  if (platform == null) {
    throw const FormatException('该链接不是网盘分享链接');
  }

  // An explicit passcode overrides whatever the link text carried.
  final effective = passcode.isEmpty
      ? link
      : ParsedLink(
          source: link.source,
          url: link.url,
          kind: link.kind,
          platform: platform,
          shareId: link.shareId,
          passcode: passcode,
        );

  final connector = services.connector(platform);
  final credential = services.store.credential(platform);
  final session = await connector.openShare(effective, credential);
  return _Share(connector, session, effective);
}

String? _optionalParent(Map<String, Object?> body) {
  final value = body['parentId'];
  if (value == null) return null;
  if (value is! String || value.isEmpty || value.length > 256) {
    throw const FormatException('字段 parentId 无效');
  }
  return value;
}

Future<void> _parse(HttpRequest request, Services services) async {
  final body = await _body(request);
  final share = await _openShare(body, services);
  final parent = _optionalParent(body) ?? share.session.rootId;
  final credential = services.store.credential(share.link.platform!);
  final files = await share.connector.list(share.session, parent, credential);
  await _json(request, 200, {
    'ok': true,
    'platform': share.link.platform?.key ?? 'unknown',
    'shareId': share.shareId,
    'title': share.session.title,
    'rootId': share.session.rootId,
    'parentId': parent,
    'count': files.length,
    'files': [for (final f in files) _file(f)],
  });
}

/// Locate [fileId] inside the share. With `parentId` the file must be a
/// direct child of that directory (what the UI browses); without it the root
/// listing is searched first and then subdirectories, breadth-first, with a
/// bounded budget so a huge share cannot turn /link into a full crawl.
Future<CloudFile?> _findFile(
  CloudConnector connector,
  BrowseSession session,
  String? parentId,
  String fileId,
  Credential? credential,
) async {
  final queue = [parentId ?? session.rootId];
  final visited = <String>{};
  var dirs = parentId == null ? 50 : 1;
  var budget = 5000;
  while (queue.isNotEmpty && dirs > 0 && budget > 0) {
    final parent = queue.removeAt(0);
    if (!visited.add(parent)) continue;
    dirs--;
    final files = await connector.list(session, parent, credential);
    budget -= files.length;
    for (final file in files) {
      if (file.id == fileId) return file;
      if (file.isDirectory && parentId == null) queue.add(file.id);
    }
  }
  return null;
}

Future<void> _link(HttpRequest request, Services services) async {
  final body = await _body(request);
  final fileId = _requireString(body, 'fileId');
  final parentId = _optionalParent(body);
  final share = await _openShare(body, services);
  final credential = services.store.credential(share.link.platform!);

  // Membership is re-validated against the live listing before minting a
  // URL — the same guard upstream relies on in `_shareDownload`.
  final target = await _findFile(
    share.connector,
    share.session,
    parentId,
    fileId,
    credential,
  );
  if (target == null) {
    throw AppException('该文件不在此分享中，请重新解析后再试');
  }
  if (target.isDirectory) {
    throw AppException('请选择文件而不是文件夹');
  }

  final spec = await share.connector.download(
    share.session,
    target,
    credential,
  );
  await _json(request, 200, {
    'ok': true,
    'platform': share.link.platform?.key ?? 'unknown',
    'shareId': share.shareId,
    'file': _file(target),
    'url': spec.url,
    'headers': spec.headers,
    'profile': spec.profile,
  });
}

Map<String, Object?> _file(CloudFile f) => {
  'id': f.id,
  'name': f.name,
  'isDirectory': f.isDirectory,
  'size': f.size,
  'parentId': f.parentId,
  if (f.modifiedAt.isNotEmpty) 'modifiedAt': f.modifiedAt,
};

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

CloudPlatform _platformFromPath(HttpRequest request, String path) {
  final segment = path.substring('/accounts/'.length);
  if (segment.isEmpty || segment.contains('/')) {
    throw const FormatException('账号地址无效');
  }
  final platform = CloudPlatform.values
      .where(
        (p) =>
            p.key.toLowerCase() == segment.toLowerCase() ||
            p.name.toLowerCase() == segment.toLowerCase(),
      )
      .firstOrNull;
  if (platform == null) {
    throw FormatException('未知平台 $segment');
  }
  return platform;
}

String _labelOf(Map<String, Object?> body, {String? fallback}) {
  final value = body['label'];
  if (value == null || (value is String && value.trim().isEmpty)) {
    return fallback ?? 'default';
  }
  if (value is! String || value.trim().length > 64) {
    throw const FormatException('字段 label 无效');
  }
  return value.trim();
}

Future<void> _listAccounts(HttpRequest request, Services services) async {
  await _json(request, 200, {
    'ok': true,
    'accounts': [
      for (final entry in services.store.entries()) entry.summary(),
    ],
  });
}

Future<void> _putAccount(
  HttpRequest request,
  Services services,
  String path,
) async {
  final platform = _platformFromPath(request, path);
  final body = await _body(request);
  final label = _labelOf(body);
  final credential = body['credential'];
  if (credential is! Map<String, Object?>) {
    throw const FormatException('缺少字段 credential');
  }
  final type = credential['type'];
  final value = credential['value'];
  if (type is! String || !{'cookie', 'token'}.contains(type)) {
    throw const FormatException('credential.type 必须是 cookie 或 token');
  }
  if (value is! String || value.trim().isEmpty) {
    throw const FormatException('credential.value 不能为空');
  }
  if (value.length > 64 * 1024) {
    throw const FormatException('credential.value 过长');
  }
  final note = body['note'];
  if (note != null && (note is! String || note.length > 512)) {
    throw const FormatException('字段 note 无效');
  }

  final existed = services.store
      .entries()
      .any((e) => e.platform == platform && e.record.label == label);
  await services.store.upsert(
    platform: platform,
    label: label,
    credential: Credential(
      label,
      credentialFieldsFor(platform, type, value),
    ),
    note: note is String ? note : '',
    activate: body['active'] == true ? true : null,
  );
  final saved = services.store
      .entries()
      .where((e) => e.platform == platform && e.record.label == label)
      .firstOrNull;
  await _json(request, 200, {
    'ok': true,
    'created': !existed,
    if (saved != null) 'account': saved.summary(),
  });
}

Future<void> _deleteAccount(
  HttpRequest request,
  Services services,
  String path,
) async {
  final platform = _platformFromPath(request, path);
  final label = request.uri.queryParameters['label']?.trim();
  final removed = label == null || label.isEmpty
      ? services
            .store
            .entries()
            .where((e) => e.platform == platform)
            .map((e) => e.record.label)
            .toList()
      : [label];
  final deleted = await services.store.remove(
    platform,
    label: label == null || label.isEmpty ? null : label,
  );
  await _json(request, 200, {
    'ok': true,
    'deleted': deleted,
    'removed': deleted == 0
        ? <String>[]
        : removed.take(deleted).toList(),
  });
}

Future<void> _exportAccounts(
  HttpRequest request,
  Services services,
) async {
  final password = request.uri.queryParameters['password'] ?? '';
  final bytes = exportAccounts(services.store, password);
  final stamp = DateTime.now()
      .toIso8601String()
      .replaceAll(':', '')
      .split('.')
      .first
      .replaceAll('T', '-');
  request.response
    ..statusCode = 200
    ..headers.contentType = ContentType.json
    ..headers.set('Cache-Control', 'no-store')
    ..headers.set(
      'Content-Disposition',
      'attachment; filename="wenxi-accounts-$stamp.json"',
    )
    ..add(bytes);
  await request.response.close();
}

Future<void> _importAccounts(
  HttpRequest request,
  Services services,
) async {
  // Import files can be large (the app's envelope is base64 in JSON).
  final raw = await utf8.decoder.bind(request).join();
  if (raw.length > 20 * 1024 * 1024) {
    throw const FormatException('导入内容过大');
  }
  if (raw.trim().isEmpty) throw const FormatException('请求体为空');
  final decoded = jsonDecode(raw);
  if (decoded is! Map<String, Object?>) {
    throw const FormatException('请求体必须是 JSON 对象');
  }
  final password = decoded['password'];
  if (password != null && password is! String) {
    throw const FormatException('字段 password 无效');
  }
  final data = decoded['data'];
  if (data == null) throw const FormatException('缺少字段 data');
  // The contract allows `data` as the export file's text OR as an already
  // parsed JSON object; both arrive here as text/object respectively.
  final String content;
  if (data is String) {
    content = data;
  } else if (data is Map<String, Object?>) {
    content = jsonEncode(data);
  } else {
    throw const FormatException('字段 data 必须是字符串或 JSON 对象');
  }

  try {
    final results = await importAccounts(
      services.store,
      content,
      password is String ? password : '',
    );
    await _json(request, 200, {
      'ok': true,
      'results': [for (final r in results) r.toJson()],
    });
  } on AppException catch (error) {
    // Wrong password / malformed backup: a 400 with the app's own message.
    await _json(request, 400, {
      'ok': false,
      'error': 'bad_request',
      'message': error.message,
    });
  }
}

Future<void> _json(HttpRequest request, int status, Object? payload) async {
  final response = request.response
    ..statusCode = status
    ..headers.contentType = ContentType.json
    ..headers.set('Cache-Control', 'no-store')
    ..write(jsonEncode(payload));
  await response.close();
}
