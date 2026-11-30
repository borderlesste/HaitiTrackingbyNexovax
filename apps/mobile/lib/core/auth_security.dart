import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

const authRedirectUrl = 'com.nexovax.haititracking://login-callback';
final _authRedirect = Uri.parse(authRedirectUrl);

bool isAuthCodeCallback(Uri uri) {
  if (uri.scheme != _authRedirect.scheme ||
      uri.authority != _authRedirect.authority ||
      uri.path != _authRedirect.path ||
      uri.hasFragment) {
    return false;
  }
  final parameters = uri.queryParametersAll;
  final codes = parameters['code'];
  return parameters.length == 1 &&
      codes != null &&
      codes.length == 1 &&
      codes.single.trim().isNotEmpty;
}

class SecureAuthStorage extends LocalStorage implements GotrueAsyncStorage {
  SecureAuthStorage(this._project);

  final Uri _project;
  final _storage = const FlutterSecureStorage();

  String _key(String name) => 'auth:$_project:$name';

  @override
  Future<void> initialize() async {
    final prefs = await SharedPreferences.getInstance();
    final legacySession = 'sb-${_project.host.split('.').first}-auth-token';
    for (final (oldKey, newKey) in [
      (legacySession, 'session'),
      (
        'supabase.auth.token-code-verifier',
        'supabase.auth.token-code-verifier'
      ),
    ]) {
      final value = prefs.getString(oldKey);
      if (value == null) continue;
      if (!await _storage.containsKey(key: _key(newKey))) {
        await setItem(key: newKey, value: value);
      }
      if (!await prefs.remove(oldKey)) {
        throw StateError('No se pudo completar la migración de la sesión.');
      }
    }
  }

  @override
  Future<String?> accessToken() => getItem(key: 'session');

  @override
  Future<bool> hasAccessToken() => _storage.containsKey(key: _key('session'));

  @override
  Future<void> persistSession(String persistSessionString) =>
      setItem(key: 'session', value: persistSessionString);

  @override
  Future<void> removePersistedSession() => removeItem(key: 'session');

  @override
  Future<String?> getItem({required String key}) =>
      _storage.read(key: _key(key));

  @override
  Future<void> setItem({required String key, required String value}) =>
      _storage.write(key: _key(key), value: value);

  @override
  Future<void> removeItem({required String key}) =>
      _storage.delete(key: _key(key));
}
