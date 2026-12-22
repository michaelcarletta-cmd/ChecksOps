import { isJpegMagic } from '../parity/checkalt-image.mjs';
import {
  CHECKALT_IMAGE_ERROR,
  bytesToBase64,
  evaluateCheckAltImageCompliance,
  failCheckAltImageCompliance,
  isAllowedCheckAltArtifactPath,
  isCheckAltArtifactPath,
  normalizeClaimRel,
  normalizeToCheckAltCanvas,
  resolveCheckAltArtifactPaths,
  sha256,
} from './checkalt-image-compliance.mjs';

export const MAX_TOTAL_B64_CHARS = 1_600_000;

const isSvgBytes = (bytes) => {
  if (!bytes || !bytes.length) return false;
  const head = Buffer.from(bytes).subarray(0, 64).toString('utf8').trim().toLowerCase();
  return head.startsWith('<svg') || head.includes('<svg');
};

export const imageFail = (error, extra = {}) => ({
  ok: false,
  statusCode: extra.statusCode || 400,
  error,
  liveProviderCalled: false,
  productionExecution: false,
  message: extra.message || 'Deposit-ready JPEG required on both sides before CheckAlt HTTP.',
  ...extra,
});

export async function downloadClaimFileBytes(path, deps = {}) {
  if (!path) return null;
  if (typeof deps.downloadClaimFile === 'function') return deps.downloadClaimFile(path);
  const { GetObjectCommand, S3Client } = await import('@aws-sdk/client-s3');
  const { s3KeyFor } = await import('../../storage-paths.mjs');
  const bucket = process.env.FILES_BUCKET;
  if (!bucket) throw Object.assign(new Error('FILES_BUCKET is not configured'), { statusCode: 503 });
  const key = s3KeyFor('claim-files', path);
  if (!key) throw Object.assign(new Error(`invalid claim-files path: ${path}`), { statusCode: 400 });
  const s3 = deps.s3 || new S3Client({ region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1' });
  const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const chunks = [];
  for await (const chunk of out.Body) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function uploadClaimFileBytes(path, bytes, deps = {}) {
  if (typeof deps.uploadClaimFile === 'function') return deps.uploadClaimFile(path, bytes, 'image/jpeg');
  const { PutObjectCommand, S3Client } = await import('@aws-sdk/client-s3');
  const { s3KeyFor } = await import('../../storage-paths.mjs');
  const bucket = process.env.FILES_BUCKET;
  if (!bucket) throw Object.assign(new Error('FILES_BUCKET is not configured'), { statusCode: 503 });
  const key = s3KeyFor('claim-files', path);
  if (!key) throw Object.assign(new Error('invalid claim-files path'), { statusCode: 400 });
  const s3 = deps.s3 || new S3Client({ region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1' });
  return s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentType: 'image/jpeg' }));
}

const isMissingObject = (error) => (
  error?.name === 'NoSuchKey' || error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404
);

/** The file's bytes, or null when it is not in storage. Any other failure (access, network) still throws. */
const downloadIfPresent = async (path, deps) => {
  try {
    return await downloadClaimFileBytes(path, deps);
  } catch (error) {
    if (isMissingObject(error)) return null;
    throw error;
  }
};

const assertCompliantJpeg = async (bytes, side) => {
  if (!bytes || !bytes.length) {
    return failCheckAltImageCompliance(side, `${side}_missing`);
  }
  if (isSvgBytes(bytes) || !isJpegMagic(bytes)) {
    return failCheckAltImageCompliance(side, `${side}_invalid_jpeg`);
  }
  const report = evaluateCheckAltImageCompliance(bytes, side);
  if (!report.pass) {
    return failCheckAltImageCompliance(side, report.reason, {
      width: report.width,
      height: report.height,
      bytes: report.bytes,
    });
  }
  return { ok: true, bytes, report };
};

/**
 * The bank-ready front for a submit nobody pressed Deposit for. The browser writes that copy only when a person
 * presses Deposit (src/lib/prepareCheckAltDeposit.ts), so the scheduled job builds it here by the same rule: reuse a
 * compliant copy, else build one from the check's own front photo, store it at the same path, and use those bytes.
 * The original photo is never changed. A photo that cannot be made compliant is refused with its reason.
 */
async function loadOrBuildFront(check, artifactPath, deps) {
  const existing = await downloadIfPresent(artifactPath, deps);
  const ready = await assertCompliantJpeg(existing, 'front');
  if (ready.ok) return ready;

  const source = normalizeClaimRel(check.front_image_path);
  // The recorded front is itself the bank copy: there is no photo to build from.
  if (!source || isCheckAltArtifactPath(source)) return ready;
  const sourceBytes = await downloadIfPresent(source, deps);
  if (!sourceBytes?.length) return failCheckAltImageCompliance('front', 'front_source_missing');

  let built;
  try {
    built = normalizeToCheckAltCanvas(sourceBytes);
  } catch {
    // Not a JPEG or PNG, or not decodable.
    return failCheckAltImageCompliance('front', 'front_source_unreadable');
  }
  if (!built.ok) return failCheckAltImageCompliance('front', `front_${built.error}`);
  const front = await assertCompliantJpeg(built.bytes, 'front');
  if (!front.ok) return front;
  // Stored before anything is sent, so the image the bank gets is always on file.
  await uploadClaimFileBytes(artifactPath, front.bytes, deps);
  return front;
}

/** `automated` is set only by the scheduled auto-deposit job's submit; every other caller reads what is stored. */
export async function loadProductionDepositImages(check, body = {}, deps = {}, { automated = false } = {}) {
  if (body.frontImage || body.rearImage || body.front_image || body.rear_image) {
    return imageFail('untrusted_image_bytes', {
      statusCode: 400,
      message: 'Browser-supplied image bytes are ignored. Server loads deposit JPEGs from S3.',
    });
  }

  const resolved = resolveCheckAltArtifactPaths(check, body);
  if (!resolved.front || !isCheckAltArtifactPath(resolved.front)) {
    return failCheckAltImageCompliance('front', 'front_missing');
  }
  if (!resolved.rear || !isCheckAltArtifactPath(resolved.rear)) {
    return failCheckAltImageCompliance('rear', 'rear_missing');
  }
  if (!isAllowedCheckAltArtifactPath(check, resolved.front)) {
    return imageFail('prepared_path_denied', { statusCode: 403, side: 'front' });
  }
  if (!isAllowedCheckAltArtifactPath(check, resolved.rear)) {
    return imageFail('prepared_path_denied', { statusCode: 403, side: 'back' });
  }

  const front = automated
    ? await loadOrBuildFront(check, resolved.front, deps)
    : await assertCompliantJpeg(await downloadClaimFileBytes(resolved.front, deps), 'front');
  if (!front.ok) return front;

  const rearBytes = automated
    ? await downloadIfPresent(resolved.rear, deps)
    : await downloadClaimFileBytes(resolved.rear, deps);
  const rear = await assertCompliantJpeg(rearBytes, 'rear');
  if (!rear.ok) return rear;

  const frontImage = bytesToBase64(front.bytes);
  const rearImage = bytesToBase64(rear.bytes);
  if (frontImage.length + rearImage.length > MAX_TOTAL_B64_CHARS) {
    return imageFail('images_too_large', {
      error: CHECKALT_IMAGE_ERROR,
      message: 'Combined check images exceed CheckAlt payload limit.',
    });
  }

  return {
    ok: true,
    frontImage,
    rearImage,
    frontPath: resolved.front,
    rearPath: resolved.rear,
    frontSha256: sha256(front.bytes),
    rearSha256: sha256(rear.bytes),
    imagePipeline: 'checkalt_official_canvas_base64',
    compliance: {
      error: null,
      front: front.report,
      rear: rear.report,
      overall: 'PASS',
    },
  };
}
