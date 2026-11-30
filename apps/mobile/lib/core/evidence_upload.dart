import 'dart:io';
import 'dart:typed_data';

import 'package:supabase_flutter/supabase_flutter.dart';

const _maxEvidenceBytes = 10 * 1024 * 1024;

enum EvidencePurpose {
  contribution('contribution', ''),
  correction('correction', ''),
  organizationDocument('organization_document', 'org-docs/'),
  establishment('establishment', 'establishments/');

  const EvidencePurpose(this.header, this.folder);

  final String header;
  final String folder;
}

enum EvidenceType {
  jpeg('jpg', 'image/jpeg', [0xff, 0xd8, 0xff]),
  png('png', 'image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  pdf('pdf', 'application/pdf', [0x25, 0x50, 0x44, 0x46, 0x2d]);

  const EvidenceType(this.extension, this.mimeType, this._signature);

  final String extension;
  final String mimeType;
  final List<int> _signature;
}

class InvalidEvidence extends FormatException {
  const InvalidEvidence(super.message);
}

Future<EvidenceType> inspectEvidence(File file, {bool allowPdf = false}) async {
  final input = await file.open();
  try {
    _checkLength(await input.length());
    return _detectType(await input.read(8), allowPdf: allowPdf);
  } finally {
    await input.close();
  }
}

Future<String> uploadEvidence(
  SupabaseClient db,
  File file, {
  required EvidencePurpose purpose,
  required String userId,
  required String objectId,
}) async {
  const rejected = InvalidEvidence('No se pudo subir la evidencia.');
  final Uint8List bytes;
  final input = await file.open();
  try {
    final length = await input.length();
    _checkLength(length);
    bytes = await input.read(length + 1);
    if (bytes.length != length) throw rejected;
  } finally {
    await input.close();
  }

  final type = _detectType(bytes,
      allowPdf: purpose == EvidencePurpose.organizationDocument);
  // Los borradores antiguos usaban .jpg incluso si el contenido era PNG.
  final extension =
      purpose == EvidencePurpose.contribution && file.path.endsWith('.jpg')
          ? 'jpg'
          : type.extension;
  final name = '$objectId.$extension';
  final path = '$userId/${purpose.folder}$name';
  final session = await db.auth.getSession();
  if (session == null ||
      session.user.id != userId ||
      db.auth.currentSession?.user.id != userId) {
    throw const AuthException('La sesión cambió');
  }

  final FunctionResponse response;
  try {
    response =
        await db.functions.invoke('upload-evidence', body: bytes, headers: {
      'Content-Type': 'application/octet-stream',
      'Authorization': 'Bearer ${session.accessToken}',
      'x-evidence-purpose': purpose.header,
      'x-evidence-name': name,
    });
  } on FunctionException catch (e) {
    if (e.status == 409) {
      throw const InvalidEvidence(
          'Ya existe un archivo distinto para esta evidencia.');
    }
    if (e.status == 0 ||
        e.status == 408 ||
        e.status == 429 ||
        e.status >= 500) {
      throw const HttpException('No se pudo subir la evidencia.');
    }
    throw rejected;
  } on FormatException {
    throw rejected;
  }
  final data = response.data;
  if ((response.status != 200 && response.status != 201) ||
      data is! Map ||
      data['path'] != path ||
      data['alreadyExists'] is! bool) {
    throw rejected;
  }
  return path;
}

void _checkLength(int length) {
  if (length == 0 || length > _maxEvidenceBytes) {
    throw const InvalidEvidence(
        'El archivo debe tener contenido y pesar como máximo 10 MiB.');
  }
}

EvidenceType _detectType(Uint8List header, {required bool allowPdf}) {
  for (final type in EvidenceType.values) {
    final signature = type._signature;
    if ((allowPdf || type != EvidenceType.pdf) &&
        header.length >= signature.length &&
        signature.indexed.every((byte) => header[byte.$1] == byte.$2)) {
      return type;
    }
  }
  throw InvalidEvidence(allowPdf
      ? 'Elige un archivo JPEG, PNG o PDF.'
      : 'Elige una imagen JPEG o PNG.');
}
