import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:haiti_tracking/core/auth_security.dart';
import 'package:haiti_tracking/core/evidence_upload.dart';
import 'package:haiti_tracking/features/auth/recover_password_screen.dart';
import 'package:haiti_tracking/features/contributions/contribution_draft.dart';
import 'package:haiti_tracking/features/contributions/contribution_service.dart';
import 'package:haiti_tracking/features/profile/help_support_screen.dart';
import 'package:haiti_tracking/features/profile/privacy_security_screen.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('La política de privacidad solo puede abrir un enlace HTTPS', () {
    expect(privacyPolicyUri('https://policy.example.invalid/privacy')?.host,
        'policy.example.invalid');
    for (final value in [
      null,
      0,
      '',
      'http://policy.example.invalid',
      'https:/privacy',
      'https://user:fixture@policy.example.invalid/privacy',
      'javascript:invalid'
    ]) {
      expect(privacyPolicyUri(value), isNull);
    }
  });

  testWidgets(
      'El motivo de eliminación es opcional y el mensaje de soporte es obligatorio',
      (tester) async {
    for (final kind in [TicketKind.deletion, TicketKind.question]) {
      await tester.pumpWidget(MaterialApp(
        home: NewTicketScreen(key: ValueKey(kind), kind: kind),
      ));
      final validate = tester
          .widget<TextFormField>(find.byType(TextFormField).last)
          .validator!;
      expect(validate('   '), kind == TicketKind.deletion ? isNull : isNotNull);
      expect(validate('abc'), isNotNull);
      expect(validate('abcde'), isNull);
    }
  });

  test('El callback acepta solo el código PKCE para el destino de Auth', () {
    expect(isAuthCodeCallback(Uri.parse('$authRedirectUrl?code=one')), isTrue);
    for (final value in [
      authRedirectUrl,
      '$authRedirectUrl?code=',
      '$authRedirectUrl?code=one&code=two',
      '$authRedirectUrl?code=one#fragment',
      '$authRedirectUrl#access_token=invalid-fixture',
      '$authRedirectUrl?code=one&access_token=invalid-fixture',
      '$authRedirectUrl/other?code=one',
      '$authRedirectUrl:9?code=one',
      'com.nexovax.haititracking://other?code=one',
      'https://login-callback?code=one',
    ]) {
      expect(isAuthCodeCallback(Uri.parse(value)), isFalse, reason: value);
    }
  });

  test(
      'Las sesiones y verificadores migran a almacenamiento seguro por proyecto',
      () async {
    const sessionKey = 'sb-staging-auth-token';
    const verifierKey = 'supabase.auth.token-code-verifier';
    SharedPreferences.setMockInitialValues({
      sessionKey: 'old-session',
      verifierKey: 'old-verifier',
      'language': 'es',
    });
    FlutterSecureStorage.setMockInitialValues({});
    final project = Uri.parse('https://staging.example.invalid');
    final storage = SecureAuthStorage(project);
    await storage.initialize();
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.containsKey(sessionKey), isFalse);
    expect(prefs.containsKey(verifierKey), isFalse);
    expect(prefs.getString('language'), 'es');
    expect(await storage.hasAccessToken(), isTrue);
    expect(await storage.accessToken(), 'old-session');
    expect(await storage.getItem(key: verifierKey), 'old-verifier');

    await storage.persistSession('new-session');
    await prefs.setString(sessionKey, 'already-migrated');
    final restarted = SecureAuthStorage(project);
    await restarted.initialize();
    expect(await restarted.accessToken(), 'new-session');
    expect(prefs.containsKey(sessionKey), isFalse);

    final otherProject = SecureAuthStorage(Uri.parse('https://other.invalid'));
    await otherProject.initialize();
    expect(await otherProject.hasAccessToken(), isFalse);
    expect(await otherProject.getItem(key: verifierKey), isNull);
    await restarted.removePersistedSession();
    await restarted.removeItem(key: verifierKey);
    expect(await restarted.hasAccessToken(), isFalse);
    expect(await restarted.getItem(key: verifierKey), isNull);
  });

  test(
      'La cola separa cuentas, conserva borradores paralelos e ignora los v1 sin dueño',
      () async {
    const legacy = ['{"id":"sin-propietario"}'];
    SharedPreferences.setMockInitialValues(
        {'pending_contributions_v1': legacy});
    final store = DraftStore();
    final owner = _draft('a', 'one');
    final other = _draft('b', 'one');

    await Future.wait(
        [store.save(owner), store.save(_draft('a', 'two')), store.save(other)]);

    expect((await store.all('a')).map((draft) => draft.id),
        unorderedEquals(['one', 'two']));
    expect((await store.all('b')).single.userId, 'b');
    expect(await store.all('c'), isEmpty);
    await store.remove(owner);
    expect((await store.all('a')).single.id, 'two');
    expect((await store.all('b')).single.id, 'one');
    expect(
        (await SharedPreferences.getInstance())
            .getStringList('pending_contributions_v1'),
        legacy);
  });

  test(
      'Recuperación por SMS no registra usuarios y responde igual ante estados de cuenta',
      () async {
    const phone = '+50937123456';
    for (final result in <AuthException?>[
      null,
      const AuthApiException('Account status', code: 'user_not_found'),
      const AuthApiException('Account status', code: 'signup_disabled'),
      const AuthApiException('Account status', code: 'user_banned'),
      const AuthApiException('Rate limit', statusCode: '429'),
      AuthRetryableFetchException(statusCode: '500'),
    ]) {
      final auth = _RecoveryAuth(result);
      await requestPasswordRecovery(auth, phone, byPhone: true);
      expect(auth.phone, phone);
      expect(auth.shouldCreateUser, isFalse);
    }
  });

  test(
      'Recuperación por correo usa el enlace existente y permite informar un fallo de red',
      () async {
    const email = 'account@example.invalid';
    final auth = _RecoveryAuth(
        const AuthApiException('Account status', code: 'user_not_found'));
    await requestPasswordRecovery(auth, email, byPhone: false);
    expect(auth.email, email);
    expect(auth.redirectTo, authRedirectUrl);

    await expectLater(
      requestPasswordRecovery(
          _RecoveryAuth(AuthRetryableFetchException()), email,
          byPhone: false),
      throwsA(isA<AuthRetryableFetchException>()),
    );
  });

  test(
      'Los archivos de evidencia deben contener datos y respetar el límite de 10 MiB',
      () async {
    final directory =
        await Directory.systemTemp.createTemp('haiti-evidence-test');
    addTearDown(directory.delete);
    final file = await File('${directory.path}/photo.jpg').create();
    addTearDown(file.delete);
    await expectLater(inspectEvidence(file), throwsA(isA<InvalidEvidence>()));

    final handle = await file.open(mode: FileMode.write);
    addTearDown(handle.close);
    await handle.writeFrom([0xff, 0xd8, 0xff]);
    const ceiling = 10 * 1024 * 1024;
    await handle.truncate(ceiling);
    expect(await inspectEvidence(file), EvidenceType.jpeg);
    await handle.truncate(ceiling + 1);
    await expectLater(inspectEvidence(file), throwsA(isA<InvalidEvidence>()));
  });

  test('Las firmas determinan MIME y extensión según el flujo', () async {
    final directory =
        await Directory.systemTemp.createTemp('haiti-evidence-test');
    addTearDown(directory.delete);
    final file = await File('${directory.path}/photo.jpg').create();
    addTearDown(file.delete);

    await file.writeAsBytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    final picture = await inspectEvidence(file);
    expect(picture.extension, 'png');
    expect(picture.mimeType, 'image/png');

    await file.writeAsString('%PDF-1.7\n');
    await expectLater(inspectEvidence(file), throwsA(isA<InvalidEvidence>()));
    final document = await inspectEvidence(file, allowPdf: true);
    expect(document.extension, 'pdf');
    expect(document.mimeType, 'application/pdf');

    await file.writeAsString('not an image');
    await expectLater(
        inspectEvidence(file, allowPdf: true), throwsA(isA<InvalidEvidence>()));
    await file.writeAsBytes([0xff, 0xd8]);
    await expectLater(inspectEvidence(file), throwsA(isA<InvalidEvidence>()));
  });

  test(
      'La función recibe bytes sin modificar y conserva las rutas de evidencia',
      () async {
    await HttpOverrides.runWithHttpOverrides(() async {
      const userId = '32da943e-fdc7-4894-9d47-86632a04ac1e';
      const objectId = '4a3cbe7c-ccd5-400f-8fbb-e24060ad15df';
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      SharedPreferences.setMockInitialValues({});
      final supabase = await Supabase.initialize(
        url: 'http://${server.address.address}:${server.port}',
        publishableKey: 'sb_publishable_synthetic_fixture',
        debug: false,
        authOptions: const FlutterAuthClientOptions(
          autoRefreshToken: false,
          detectSessionInUri: false,
          persistSession: false,
        ),
      );
      addTearDown(supabase.dispose);
      final db = supabase.client;
      final tokenPayload = base64Url
          .encode(utf8.encode(jsonEncode({
            'sub': userId,
            'exp': DateTime.now()
                    .add(const Duration(minutes: 10))
                    .millisecondsSinceEpoch ~/
                1000,
          })))
          .replaceAll('=', '');
      final token = 'eyJhbGciOiJIUzI1NiJ9.$tokenPayload.fixture';
      await db.auth.setInitialSession(jsonEncode({
        'access_token': token,
        'token_type': 'bearer',
        'user': {
          'id': userId,
          'aud': 'authenticated',
          'created_at': '2026-01-01T00:00:00Z'
        },
      }));

      final requests = <Map<String, Object?>>[];
      var status = 201;
      var response = <String, Object>{};
      server.listen((request) async {
        requests.add({
          'method': request.method,
          'path': request.uri.path,
          'authorization': request.headers.value('authorization'),
          'content-type': request.headers.value('content-type'),
          'purpose': request.headers.value('x-evidence-purpose'),
          'name': request.headers.value('x-evidence-name'),
          'bytes': await request.expand((chunk) => chunk).toList(),
        });
        if (request.uri.path == '/rest/v1/mission_contributions') {
          request.response.statusCode = 201;
        } else {
          request.response.statusCode = status;
          request.response.headers.contentType = ContentType.json;
          request.response.write(jsonEncode(response));
        }
        await request.response.close();
      });

      final directory =
          await Directory.systemTemp.createTemp('haiti-evidence-wire');
      addTearDown(() => directory.delete(recursive: true));
      final png = base64Decode(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlFf40AAAAASUVORK5CYII=');
      final pdf = ascii.encode('%PDF-1.7\n%%EOF');
      final photo =
          await File('${directory.path}/legacy.jpg').writeAsBytes(png);
      final document =
          await File('${directory.path}/document.pdf').writeAsBytes(pdf);
      const correctionId = '${objectId}_b802a943';
      for (final (purpose, tag, file, id, filename, folder, bytes) in [
        (
          EvidencePurpose.contribution,
          'contribution',
          photo,
          objectId,
          '$objectId.jpg',
          '',
          png
        ),
        (
          EvidencePurpose.correction,
          'correction',
          photo,
          correctionId,
          '$correctionId.png',
          '',
          png
        ),
        (
          EvidencePurpose.organizationDocument,
          'organization_document',
          document,
          objectId,
          '$objectId.pdf',
          'org-docs/',
          pdf
        ),
        (
          EvidencePurpose.establishment,
          'establishment',
          photo,
          objectId,
          '$objectId.png',
          'establishments/',
          png
        ),
      ]) {
        final path = '$userId/$folder$filename';
        response = {'path': path, 'alreadyExists': false};
        expect(
            await uploadEvidence(db, file,
                purpose: purpose, userId: userId, objectId: id),
            path);
        expect(requests.last, {
          'method': 'POST',
          'path': '/functions/v1/upload-evidence',
          'authorization': 'Bearer $token',
          'content-type': 'application/octet-stream',
          'purpose': tag,
          'name': filename,
          'bytes': bytes,
        });
      }

      Future<String> sendDraft() => uploadEvidence(
            db,
            photo,
            purpose: EvidencePurpose.contribution,
            userId: userId,
            objectId: objectId,
          );
      status = 200;
      response = {'path': '$userId/$objectId.jpg', 'alreadyExists': true};
      expect(await sendDraft(), '$userId/$objectId.jpg');
      response = {'path': 'other/$objectId.jpg', 'alreadyExists': true};
      await expectLater(sendDraft(), throwsA(isA<InvalidEvidence>()));
      status = 409;
      response = {'message': 'detalle privado de la función'};
      await expectLater(
          sendDraft(),
          throwsA(isA<InvalidEvidence>().having(
            (e) => e.message,
            'message',
            'Ya existe un archivo distinto para esta evidencia.',
          )));
      status = 415;
      await expectLater(
          sendDraft(),
          throwsA(isA<InvalidEvidence>().having(
            (e) => e.message,
            'message',
            'No se pudo subir la evidencia.',
          )));
      status = 503;
      await expectLater(sendDraft(), throwsA(isA<HttpException>()));

      await expectLater(
          uploadEvidence(db, photo,
              purpose: EvidencePurpose.contribution,
              userId: 'other',
              objectId: objectId),
          throwsA(isA<AuthException>()));
      await expectLater(
          uploadEvidence(db, document,
              purpose: EvidencePurpose.establishment,
              userId: userId,
              objectId: objectId),
          throwsA(isA<InvalidEvidence>()));
      expect(requests, hasLength(9));

      final store = DraftStore();
      final service = ContributionService(store: store);
      final draft = _draft(userId, objectId, photoPath: photo.path);
      expect(await service.submit(draft), SubmitResult.savedOffline);
      expect((await store.all(userId)).single.id, objectId);
      status = 409;
      expect(await service.syncPending(), 0);
      expect((await store.all(userId)).single.lastError,
          'Ya existe un archivo distinto para esta evidencia.');
      expect(requests.where((request) => request['path'] == '/rest/v1/mission_contributions'), isEmpty);

      status = 200;
      response = {'path': '$userId/$objectId.jpg', 'alreadyExists': true};
      expect(await service.syncPending(), 1);
      expect(await store.all(userId), isEmpty);
      expect(requests.last['path'], '/rest/v1/mission_contributions');
      final inserted = jsonDecode(utf8.decode(requests.last['bytes'] as List<int>));
      expect(inserted['photo_paths'], ['$userId/$objectId.jpg']);
    }, _LocalHttpOverrides());
  });
}

class _LocalHttpOverrides extends HttpOverrides {}

ContributionDraft _draft(String userId, String id, {String photoPath = '/photo.jpg'}) => ContributionDraft(
      id: id,
      userId: userId,
      missionId: 'mission',
      missionTitle: 'Mission',
      name: 'Place',
      category: 'Shop',
      lat: 18.5,
      lng: -72.3,
      accuracyM: 5,
      capturedAt: DateTime.utc(2026),
      photoPath: photoPath,
    );

class _RecoveryAuth extends Fake implements GoTrueClient {
  _RecoveryAuth(this.result);

  final AuthException? result;
  String? phone;
  bool? shouldCreateUser;
  String? email;
  String? redirectTo;

  @override
  Future<void> signInWithOtp({
    String? email,
    String? phone,
    String? emailRedirectTo,
    bool? shouldCreateUser,
    Map<String, dynamic>? data,
    String? captchaToken,
    OtpChannel channel = OtpChannel.sms,
  }) async {
    this.phone = phone;
    this.shouldCreateUser = shouldCreateUser;
    if (result != null) throw result!;
  }

  @override
  Future<void> resetPasswordForEmail(String email,
      {String? redirectTo, String? captchaToken}) async {
    this.email = email;
    this.redirectTo = redirectTo;
    if (result != null) throw result!;
  }
}
