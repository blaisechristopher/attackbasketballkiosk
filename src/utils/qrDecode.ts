import jsQR from 'jsqr';
import {
  BarcodeFormat,
  BinaryBitmap,
  DecodeHintType,
  GlobalHistogramBinarizer,
  HybridBinarizer,
  QRCodeReader,
  RGBLuminanceSource,
  type ResultPoint,
} from '@zxing/library';

const zxingReader = new QRCodeReader();
const zxingLiveHints = new Map<DecodeHintType, unknown>();
zxingLiveHints.set(DecodeHintType.TRY_HARDER, true);
zxingLiveHints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.QR_CODE]);

export type QrDecodeEngine = 'native' | 'jsqr' | 'zxing';
export type QrDecodeMode = 'live' | 'photo';

const CONTROL_CHAR_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFD]/;

/**
 * Rejects empty, oversized, or binary/control-character strings that decoders
 * can hallucinate from textured backgrounds like rugs or fabric.
 */
export function isCleanQrText(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (CONTROL_CHAR_REGEX.test(trimmed)) return null;
  return trimmed;
}

function dist(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Validates that a detected QR bounding box is large enough and roughly square
 * (rejects tiny noise clusters or long thin stripes from patterned surfaces).
 */
export function isValidQrBox(
  width: number,
  height: number,
  minSize = 48,
  maxAspectRatio = 2.2
): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return false;
  if (width < minSize || height < minSize) return false;
  const minDim = Math.min(width, height);
  const maxDim = Math.max(width, height);
  return maxDim / minDim <= maxAspectRatio;
}

interface QrPoint {
  x: number;
  y: number;
}

function isValidJsQrQuad(
  location:
    | {
        topLeftCorner: QrPoint;
        topRightCorner: QrPoint;
        bottomRightCorner: QrPoint;
        bottomLeftCorner: QrPoint;
      }
    | undefined,
  minSide = 48,
  maxAspectRatio = 2.3
): boolean {
  if (!location) return false;
  const tl = location.topLeftCorner;
  const tr = location.topRightCorner;
  const br = location.bottomRightCorner;
  const bl = location.bottomLeftCorner;

  const sides = [dist(tl, tr), dist(tr, br), dist(br, bl), dist(bl, tl)];
  const shortest = Math.min(...sides);
  const longest = Math.max(...sides);
  if (!Number.isFinite(shortest) || !Number.isFinite(longest)) return false;
  if (shortest < minSide) return false;
  if (longest / shortest > maxAspectRatio) return false;

  // Shoelace area check to reject collapsed/twisted quads
  const area =
    Math.abs(
      tl.x * tr.y -
        tr.x * tl.y +
        (tr.x * br.y - br.x * tr.y) +
        (br.x * bl.y - bl.x * br.y) +
        (bl.x * tl.y - tl.x * bl.y)
    ) / 2;

  return area >= minSide * minSide * 0.45;
}

function isValidZxingPoints(
  points: ResultPoint[] | undefined,
  minSpan = 42,
  maxAspectRatio = 2.6
): boolean {
  if (!points || points.length < 3) return false;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of points) {
    if (!pt) continue;
    const x = pt.getX();
    const y = pt.getY();
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const w = maxX - minX;
  const h = maxY - minY;
  return isValidQrBox(w, h, minSpan, maxAspectRatio);
}

export function rgbaToLuminance(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): Uint8ClampedArray {
  const count = width * height;
  const lum = new Uint8ClampedArray(count);
  for (let i = 0, p = 0; i < count; i += 1, p += 4) {
    lum[i] = (rgba[p] * 306 + rgba[p + 1] * 601 + rgba[p + 2] * 117) >> 10;
  }
  return lum;
}

/**
 * Fast integral-image adaptive threshold used ONLY as a manual Scan Photo fallback
 * (never on live camera frames, where local binarization amplifies rug/carpet noise).
 */
function adaptiveThresholdRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): Uint8ClampedArray {
  const lum = rgbaToLuminance(rgba, width, height);
  const w1 = width + 1;
  const integral = new Uint32Array(w1 * (height + 1));

  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    const rowOff = y * width;
    const intOff = (y + 1) * w1;
    const prevIntOff = y * w1;
    for (let x = 0; x < width; x += 1) {
      rowSum += lum[rowOff + x];
      integral[intOff + x + 1] = integral[prevIntOff + x + 1] + rowSum;
    }
  }

  const radius = Math.max(8, Math.min(24, Math.round(Math.min(width, height) / 24)));
  const out = new Uint8ClampedArray(rgba.length);
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);
    const rowOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        integral[(y1 + 1) * w1 + (x1 + 1)] -
        integral[y0 * w1 + (x1 + 1)] -
        integral[(y1 + 1) * w1 + x0] +
        integral[y0 * w1 + x0];
      const mean = sum / area;
      const v = lum[rowOff + x] < mean - 7 ? 0 : 255;
      const p = (rowOff + x) * 4;
      out[p] = v;
      out[p + 1] = v;
      out[p + 2] = v;
      out[p + 3] = 255;
    }
  }
  return out;
}

export function decodeRgbaWithJsQr(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  minSide = 48
): string | null {
  try {
    const hit = jsQR(rgba, width, height, {
      inversionAttempts: 'attemptBoth',
    });
    if (!hit) return null;
    const text = isCleanQrText(hit.data);
    if (!text) return null;
    if (!isValidJsQrQuad(hit.location, minSide)) return null;
    return text;
  } catch {
    return null;
  }
}

export function decodeRgbaWithZxing(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options?: {
    includeGlobalHistogram?: boolean;
    includeInverted?: boolean;
    minSpan?: number;
  }
): string | null {
  if (width < 48 || height < 48) return null;
  const includeGlobal = options?.includeGlobalHistogram ?? false;
  const includeInverted = options?.includeInverted ?? true;
  const minSpan = options?.minSpan ?? 42;

  try {
    const lum = rgbaToLuminance(rgba, width, height);
    const source = new RGBLuminanceSource(lum, width, height);

    const attempts = [
      () => new BinaryBitmap(new HybridBinarizer(source)),
      ...(includeInverted
        ? [() => new BinaryBitmap(new HybridBinarizer(source.invert()))]
        : []),
      ...(includeGlobal
        ? [() => new BinaryBitmap(new GlobalHistogramBinarizer(source))]
        : []),
    ];

    for (const makeBitmap of attempts) {
      try {
        zxingReader.reset();
        const result = zxingReader.decode(makeBitmap(), zxingLiveHints);
        const text = isCleanQrText(result?.getText());
        if (!text) continue;
        if (!isValidZxingPoints(result?.getResultPoints(), minSpan)) continue;
        return text;
      } catch {
        // Expected when frame does not contain a readable QR code
      }
    }
  } catch {
    // Ignore unexpected decoder failures on individual frames
  }
  return null;
}

export function decodeRgbaBestEffort(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options?: {
    mode?: QrDecodeMode;
    tryAdaptive?: boolean;
    tryZxing?: boolean;
  }
): { text: string; engine: 'jsqr' | 'zxing' } | null {
  if (width < 48 || height < 48) return null;
  const mode: QrDecodeMode = options?.mode ?? 'live';
  const minSide = mode === 'live' ? 52 : 32;
  const minZxingSpan = mode === 'live' ? 44 : 28;

  // 1. Direct jsQR with strict quad geometry validation
  const directJsQr = decodeRgbaWithJsQr(rgba, width, height, minSide);
  if (directJsQr) return { text: directJsQr, engine: 'jsqr' };

  // 2. ZXing HybridBinarizer (live skips noisy GlobalHistogramBinarizer)
  if (options?.tryZxing !== false) {
    const zxingText = decodeRgbaWithZxing(rgba, width, height, {
      includeGlobalHistogram: mode === 'photo',
      includeInverted: true,
      minSpan: minZxingSpan,
    });
    if (zxingText) return { text: zxingText, engine: 'zxing' };
  }

  // 3. Adaptive local threshold pass ONLY for manual Scan Photo (prevents rug hallucinations live)
  if (mode === 'photo' && options?.tryAdaptive) {
    const thresholded = adaptiveThresholdRgba(rgba, width, height);
    const adaptiveJsQr = decodeRgbaWithJsQr(thresholded, width, height, minSide);
    if (adaptiveJsQr) return { text: adaptiveJsQr, engine: 'jsqr' };

    if (options?.tryZxing !== false) {
      const adaptiveZxing = decodeRgbaWithZxing(thresholded, width, height, {
        includeGlobalHistogram: false,
        includeInverted: false,
        minSpan: minZxingSpan,
      });
      if (adaptiveZxing) return { text: adaptiveZxing, engine: 'zxing' };
    }
  }

  return null;
}
