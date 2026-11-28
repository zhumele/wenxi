/// Headless stand-in for `package:flutter/foundation.dart`.
///
/// The AsterLink parser core pulls Flutter's foundation library in through
/// exactly five files:
///
///   * `data/parser_rules/hub.dart`      — `ChangeNotifier` on ParserRuleHub
///   * `data/state_store.dart`           — `ChangeNotifier` + `compute`
///   * `data/state_key.dart`             — `Uint8List`, `listEquals`
///   * `diagnostics/app_log.dart`        — `ChangeNotifier`, `kReleaseMode`
///   * `platform/windows_legacy_state_key.dart` — `Uint8List`
///
/// Only that subset is implemented, and each piece is a working substitute
/// rather than a throwing stub: the HTTP service relies on `compute` really
/// running off the main isolate, and on listeners really firing.
library;

import 'dart:async';
import 'dart:isolate';
import 'dart:typed_data';

export 'dart:async' show Timer, StreamSubscription;
export 'dart:typed_data' show Uint8List;

/// True in `dart compile exe` output (dart.vm.product is set by AOT builds).
const bool kReleaseMode = bool.fromEnvironment('dart.vm.product');

/// Profile builds (`dart compile exe` with profile instrumentation).
/// Flutter defines this; AOT release output has it false.
const bool kProfileMode =
    bool.fromEnvironment('dart.vm.profile') && !kReleaseMode;

/// Debug builds only; never true for `dart compile exe`.
const bool kDebugMode = !kReleaseMode && !kProfileMode;

/// Always false outside a browser.
const bool kIsWeb = false;

/// Flutter's platform enum. The parser core only ever compares against
/// `TargetPlatform.windows` in desktop-branching code that a Linux service
/// never takes, but the type must exist for shared constant tables.
enum TargetPlatform { android, fuchsia, iOS, linux, macOS, windows }

TargetPlatform get defaultTargetPlatform => TargetPlatform.linux;

/// Rate-limited print in Flutter; a plain print is behaviourally equivalent
/// for a server process writing to stdout/journald.
void debugPrint(String? message, {int? wrapWidth}) {
  if (message != null) print(message);
}

/// Documentary annotation: "public only for tests".
const Object visibleForTesting = _Annotation('visibleForTesting');

/// Documentary annotation: "subclasses may call, external code may not".
const Object protected = _Annotation('protected');

const Object immutable = _Annotation('immutable');

const Object mustCallSuper = _Annotation('mustCallSuper');

class _Annotation {
  const _Annotation(this.name);
  final String name;
  @override
  String toString() => '@$name';
}

typedef VoidCallback = void Function();

/// Mirrors `ChangeNotifier`.
///
/// Upstream uses it so the Flutter UI rebuilds when parser state changes. In
/// the headless service nobody subscribes, but `notifyListeners()` must remain
/// safe to call from any state transition, and must tolerate a listener that
/// mutates the listener list mid-notification.
class ChangeNotifier {
  List<VoidCallback>? _listeners;
  bool _disposed = false;

  bool get hasListeners => _listeners != null && _listeners!.isNotEmpty;

  void addListener(VoidCallback listener) {
    assert(!_disposed, 'A ChangeNotifier was used after being disposed.');
    (_listeners ??= <VoidCallback>[]).add(listener);
  }

  void removeListener(VoidCallback listener) {
    _listeners?.remove(listener);
  }

  /// Subclasses override and must call `super.dispose()`.
  void dispose() {
    _disposed = true;
    _listeners = null;
  }

  @protected
  void notifyListeners() {
    if (_listeners == null) return;
    // Copy first: a listener may add or remove listeners while iterating.
    for (final listener in List<VoidCallback>.of(_listeners!)) {
      listener();
    }
  }
}

/// `ChangeNotifier` that also carries a value.
class ValueNotifier<T> extends ChangeNotifier {
  ValueNotifier(this._value);

  T _value;

  T get value => _value;

  set value(T newValue) {
    if (_value == newValue) return;
    _value = newValue;
    notifyListeners();
  }
}

/// `flutter/foundation.dart`'s `compute`.
///
/// Same contract as Flutter's: `compute(callback, message)`, callback and
/// message must be sendable across isolates, top-level or static functions are
/// the safe choice. `Isolate.run` gives us that with zero dependencies.
Future<R> compute<M, R>(
  FutureOr<R> Function(M message) callback,
  M message, {
  String? debugLabel,
}) {
  return Isolate.run(() => callback(message), debugName: debugLabel);
}

/// Element-wise list equality.
bool listEquals<T>(List<T>? a, List<T>? b) {
  if (a == null) return b == null;
  if (b == null || a.length != b.length) return false;
  for (var i = 0; i < a.length; i++) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

/// Key/value map equality.
bool mapEquals<T, U>(Map<T, U>? a, Map<T, U>? b) {
  if (a == null) return b == null;
  if (b == null || a.length != b.length) return false;
  for (final key in a.keys) {
    if (!b.containsKey(key) || b[key] != a[key]) return false;
  }
  return true;
}

/// Set equality with the same semantics Flutter documents.
bool setEquals<T>(Set<T>? a, Set<T>? b) {
  if (a == null) return b == null;
  if (b == null || a.length != b.length) return false;
  return a.containsAll(b);
}
