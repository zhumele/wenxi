/// Headless stand-in for `package:flutter/services.dart`.
///
/// Three upstream files import this:
///
///   * `data/state_key.dart`                   — `MethodChannel`, `PlatformException`
///   * `data/state_store.dart`                 — `PlatformException`
///   * `platform/windows_legacy_state_key.dart` — `PlatformException`
///
/// On a headless fnOS service there is no host application to answer a
/// channel, so `invokeMethod` throws `PlatformException(code:
/// 'MissingPluginException')` — which is precisely what flutter_secure_storage
/// does when its native plugin is absent. Upstream already treats that as
/// "OS keystore unavailable" and falls back to file storage, so no upstream
/// code path needs editing.
library;

import 'dart:async';

export 'foundation.dart'
    show Uint8List, ChangeNotifier, ValueNotifier, VoidCallback, visibleForTesting;

/// Thrown for platform-channel failures.
class PlatformException implements Exception {
  PlatformException({
    required this.code,
    this.message,
    this.details,
    this.stacktrace,
  });

  final String code;
  final String? message;
  final Object? details;
  final String? stacktrace;

  @override
  String toString() => 'PlatformException($code, $message, $details)';
}

/// Flutter's own `MissingPluginException`. Upstream catches this (not
/// `PlatformException`) in several places, e.g. `baidu_app_client.dart`, to
/// detect that a native plugin is unavailable and fall back to a pure-HTTP
/// route. It must exist as a distinct type for those catch clauses to compile.
class MissingPluginException implements Exception {
  MissingPluginException([this.message]);

  final String? message;

  @override
  String toString() => 'MissingPluginException($message)';
}

/// Stand-in for Flutter's `MethodChannel`.
///
/// Every method throws `MissingPluginException`, matching an unregistered
/// plugin. That is the honest answer: there is no native side to call.
class MethodChannel {
  const MethodChannel(this.name);

  final String name;

  Future<T> invokeMethod<T>(String method, [dynamic arguments]) async {
    // Not `MissingPluginException`: Flutter's own MethodChannel throws
    // PlatformException with that code, and upstream catches that type.
    throw PlatformException(
      code: 'MissingPluginException',
      message:
          'No implementation found for method $method on channel $name '
          '(headless parser service has no platform channels)',
    );
  }

  Future<List<T>> invokeListMethod<T>(
    String method, [
    dynamic arguments,
  ]) async {
    throw PlatformException(
      code: 'MissingPluginException',
      message:
          'No implementation found for method $method on channel $name '
          '(headless parser service has no platform channels)',
    );
  }

  Future<void> setMethodCallHandler(
    Future<dynamic> Function(MethodCall call)? handler,
  ) async {}
}

/// Minimal `MethodCall` so `setMethodCallHandler` signatures type-check.
class MethodCall {
  const MethodCall(this.method, [this.arguments]);

  final String method;
  final dynamic arguments;
}
