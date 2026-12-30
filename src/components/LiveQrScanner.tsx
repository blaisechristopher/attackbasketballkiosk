import React, { useCallback, useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import {
  Camera,
  CameraOff,
  Flashlight,
  ImagePlus,
  RefreshCw,
  VideoOff,
} from 'lucide-react';
import { CAMERA_FACING_OPTIONS, CameraFacing } from '../utils/checkinLogic';

interface BarcodeDetectorLike {
  detect: (
    source: HTMLVideoElement | HTMLCanvasElement | ImageBitmap
  ) => Promise<Array<{ rawValue?: string }>>;
}

interface BarcodeDetectorConstructorLike {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

interface ExtendedTrackCapabilities extends MediaTrackCapabilities {
  torch?: boolean;
  focusMode?: string[];
}

interface ExtendedTrackConstraintSet extends MediaTrackConstraintSet {
  torch?: boolean;
  focusMode?: string;
}

interface LiveQrScannerProps {
  enabled: boolean;
  paused: boolean;
  cameraFacing: CameraFacing;
  mirrorCamera: boolean;
  onChangeCameraFacing: (facing: CameraFacing) => void;
  onQrDetected: (decodedText: string) => void;
}

type ScannerStatus = 'disabled' | 'starting' | 'active' | 'error';

interface CameraErrorInfo {
  title: string;
  detail: string;
}

function classifyCameraError(err: unknown): CameraErrorInfo {
  const raw =
    err instanceof Error
      ? `${err.name} ${err.message}`
      : typeof err === 'string'
        ? err
        : String(err ?? '');
  const lower = raw.toLowerCase();

  if (
    lower.includes('notallowed') ||
    lower.includes('permission') ||
    lower.includes('denied')
  ) {
    return {
      title: 'Camera Access Blocked',
      detail:
        'Allow camera permissions in your browser settings, upload a QR photo, or use the member keypad.',
    };
  }

  if (
    lower.includes('notfound') ||
    lower.includes('no camera') ||
    lower.includes('requested device not found') ||
    lower.includes('overconstrained')
  ) {
    return {
      title: 'Camera Unavailable',
      detail:
        'No usable camera was detected on this device. Switch cameras above, upload a QR photo, or use the keypad.',
    };
  }

  if (lower.includes('notreadable') || lower.includes('trackstart')) {
    return {
      title: 'Camera In Use',
      detail:
        'Another app is using the camera right now. Close it and retry, or use the member keypad.',
    };
  }

  return {
    title: 'Camera Unavailable',
    detail:
      'Unable to start the live camera feed. Retry below, upload a QR photo, or use the member keypad.',
  };
}

async function createNativeQrDetector(): Promise<BarcodeDetectorLike | null> {
  const ctor = (
    globalThis as unknown as {
      BarcodeDetector?: BarcodeDetectorConstructorLike;
    }
  ).BarcodeDetector;
  if (!ctor) return null;

  try {
    if (typeof ctor.getSupportedFormats === 'function') {
      const formats = await ctor.getSupportedFormats();
      if (!formats.includes('qr_code')) return null;
    }
    return new ctor({ formats: ['qr_code'] });
  } catch {
    return null;
  }
}

async function requestCameraStream(facing: CameraFacing): Promise<MediaStream> {
  const attempts: MediaStreamConstraints[] = [
    {
      audio: false,
      video: {
        facingMode: { ideal: facing },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
    },
    {
      audio: false,
      video: {
        facingMode: facing,
      },
    },
    {
      audio: false,
      video: true,
    },
  ];

  let lastErr: unknown;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastErr = err;
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        throw err;
      }
    }
  }
  throw lastErr ?? new Error('Unable to open camera');
}

function boostContrastInPlace(imageData: ImageData): void {
  const data = imageData.data;
  let min = 255;
  let max = 0;
  for (let i = 0; i < data.length; i += 16) {
    const lum = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    if (lum < min) min = lum;
    if (lum > max) max = lum;
  }
  const range = Math.max(1, max - min);
  if (range > 180) return;
  for (let i = 0; i < data.length; i += 4) {
    const lum = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    const stretched = Math.max(0, Math.min(255, ((lum - min) * 255) / range));
    const v = stretched > 128 ? 255 : 0;
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v;
  }
}

function decodeCanvasWithJsQr(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  tryContrastBoost: boolean
): string | null {
  const { width, height } = canvas;
  if (width < 16 || height < 16) return null;

  const frame = ctx.getImageData(0, 0, width, height);
  const direct = jsQR(frame.data, width, height, {
    inversionAttempts: 'attemptBoth',
  });
  if (direct?.data?.trim()) {
    return direct.data.trim();
  }

  if (tryContrastBoost) {
    boostContrastInPlace(frame);
    const boosted = jsQR(frame.data, width, height, {
      inversionAttempts: 'attemptBoth',
    });
    if (boosted?.data?.trim()) {
      return boosted.data.trim();
    }
  }

  return null;
}

export function LiveQrScanner({
  enabled,
  paused,
  cameraFacing,
  mirrorCamera,
  onChangeCameraFacing,
  onQrDetected,
}: LiveQrScannerProps) {
  const [status, setStatus] = useState<ScannerStatus>(enabled ? 'starting' : 'disabled');
  const [errorInfo, setErrorInfo] = useState<CameraErrorInfo | null>(null);
  const [photoScanMessage, setPhotoScanMessage] = useState('');
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchEnabled, setTorchEnabled] = useState(false);
  const [engineLabel, setEngineLabel] = useState<'native' | 'jsqr'>('jsqr');
  const [retryToken, setRetryToken] = useState(0);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const runIdRef = useRef(0);
  const lastEmitRef = useRef<{ value: string; at: number } | null>(null);
  const onQrDetectedRef = useRef(onQrDetected);
  onQrDetectedRef.current = onQrDetected;

  const emitQr = useCallback((value: string) => {
    const cleaned = value.trim();
    if (!cleaned) return;
    const now = Date.now();
    const prev = lastEmitRef.current;
    if (prev && prev.value === cleaned && now - prev.at < 1400) {
      return;
    }
    lastEmitRef.current = { value: cleaned, at: now };
    onQrDetectedRef.current(cleaned);
  }, []);

  const stopStream = useCallback(() => {
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignore stop errors
        }
      });
    }
    const video = videoRef.current;
    if (video) {
      video.srcObject = null;
    }
    setTorchSupported(false);
    setTorchEnabled(false);
  }, []);

  const handleToggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !torchSupported) return;
    const next = !torchEnabled;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as ExtendedTrackConstraintSet],
      });
      setTorchEnabled(next);
    } catch {
      // Ignore if device refuses torch toggle
    }
  };

  const handlePhotoSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setPhotoScanMessage('');

    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Could not read image.'));
        el.src = objectUrl;
      });

      const maxDim = 1280;
      const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
      const width = Math.max(1, Math.round(img.naturalWidth * scale));
      const height = Math.max(1, Math.round(img.naturalHeight * scale));

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, width, height);

      const detector = await createNativeQrDetector();
      if (detector) {
        try {
          const hits = await detector.detect(canvas);
          const raw = hits[0]?.rawValue?.trim();
          if (raw) {
            emitQr(raw);
            return;
          }
        } catch {
          // Fall through to jsQR
        }
      }

      const decoded = decodeCanvasWithJsQr(canvas, ctx, true);
      if (decoded) {
        emitQr(decoded);
        return;
      }

      setPhotoScanMessage('No QR code found in that image. Try a clearer photo or enter the member number.');
    } catch {
      setPhotoScanMessage('Could not scan that photo. Try again or use the keypad.');
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  };

  useEffect(() => {
    const currentRun = ++runIdRef.current;

    if (!enabled) {
      setStatus('disabled');
      setErrorInfo(null);
      stopStream();
      return;
    }

    if (paused) {
      stopStream();
      return;
    }

    let cancelled = false;
    let rafId = 0;
    let lastTick = 0;
    let frameIndex = 0;
    let detectingNative = false;

    const startCamera = async () => {
      setStatus('starting');
      setErrorInfo(null);
      setPhotoScanMessage('');
      stopStream();

      if (cancelled || currentRun !== runIdRef.current) return;

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        if (!cancelled && currentRun === runIdRef.current) {
          setStatus('error');
          setErrorInfo(classifyCameraError('NotFoundError: no camera mediaDevices'));
        }
        return;
      }

      let stream: MediaStream;
      try {
        stream = await requestCameraStream(cameraFacing);
      } catch (err) {
        if (!cancelled && currentRun === runIdRef.current) {
          setStatus('error');
          setErrorInfo(classifyCameraError(err));
        }
        return;
      }

      if (cancelled || currentRun !== runIdRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      streamRef.current = stream;
      const track = stream.getVideoTracks()[0];
      if (track && typeof track.getCapabilities === 'function') {
        try {
          const caps = track.getCapabilities() as ExtendedTrackCapabilities;
          if (caps.torch) {
            setTorchSupported(true);
          }
          if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
            await track.applyConstraints({
              advanced: [{ focusMode: 'continuous' } as ExtendedTrackConstraintSet],
            });
          }
        } catch {
          // Optional camera tuning; ignore unsupported errors
        }
      }

      const video = videoRef.current;
      if (!video) {
        stopStream();
        return;
      }

      video.srcObject = stream;
      video.setAttribute('playsinline', 'true');
      video.muted = true;

      try {
        await video.play();
      } catch (err) {
        stopStream();
        if (!cancelled && currentRun === runIdRef.current) {
          setStatus('error');
          setErrorInfo(classifyCameraError(err));
        }
        return;
      }

      if (cancelled || currentRun !== runIdRef.current) {
        stopStream();
        return;
      }

      const nativeDetector = await createNativeQrDetector();
      if (!cancelled && currentRun === runIdRef.current) {
        setEngineLabel(nativeDetector ? 'native' : 'jsqr');
        setStatus('active');
      }

      if (!canvasRef.current) {
        canvasRef.current = document.createElement('canvas');
      }
      if (!cropCanvasRef.current) {
        cropCanvasRef.current = document.createElement('canvas');
      }

      const tick = (now: number) => {
        if (cancelled || currentRun !== runIdRef.current) return;
        rafId = requestAnimationFrame(tick);

        if (now - lastTick < 85) return;
        if (!video || video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
          return;
        }
        lastTick = now;
        frameIndex += 1;

        // 1. Hardware-accelerated BarcodeDetector (fastest & most tolerant of tilt/glare)
        if (nativeDetector && !detectingNative) {
          detectingNative = true;
          nativeDetector
            .detect(video)
            .then((hits) => {
              if (cancelled || currentRun !== runIdRef.current) return;
              const raw = hits[0]?.rawValue?.trim();
              if (raw) emitQr(raw);
            })
            .catch(() => {
              // Fall back to jsQR on the next pass
            })
            .finally(() => {
              detectingNative = false;
            });
        }

        // 2. Always pair with bundled jsQR fallback (alternating full-frame & center-crop + glare boost)
        // If native detector is available, run jsQR every 3rd frame to keep CPU light while still catching edge cases.
        if (nativeDetector && frameIndex % 3 !== 0) {
          return;
        }

        const vw = video.videoWidth;
        const vh = video.videoHeight;

        const useCrop = frameIndex % 2 === 1;
        const tryContrastBoost = frameIndex % 4 === 0;

        if (useCrop) {
          const cropSide = Math.round(Math.min(vw, vh) * 0.7);
          const sx = Math.round((vw - cropSide) / 2);
          const sy = Math.round((vh - cropSide) / 2);
          const targetSize = Math.min(480, cropSide);
          const cropCanvas = cropCanvasRef.current!;
          if (cropCanvas.width !== targetSize || cropCanvas.height !== targetSize) {
            cropCanvas.width = targetSize;
            cropCanvas.height = targetSize;
          }
          const cctx = cropCanvas.getContext('2d', { willReadFrequently: true });
          if (cctx) {
            cctx.drawImage(video, sx, sy, cropSide, cropSide, 0, 0, targetSize, targetSize);
            const hit = decodeCanvasWithJsQr(cropCanvas, cctx, tryContrastBoost);
            if (hit) {
              emitQr(hit);
              return;
            }
          }
        } else {
          const maxWidth = 640;
          const scale = Math.min(1, maxWidth / vw);
          const tw = Math.max(1, Math.round(vw * scale));
          const th = Math.max(1, Math.round(vh * scale));
          const fullCanvas = canvasRef.current!;
          if (fullCanvas.width !== tw || fullCanvas.height !== th) {
            fullCanvas.width = tw;
            fullCanvas.height = th;
          }
          const fctx = fullCanvas.getContext('2d', { willReadFrequently: true });
          if (fctx) {
            fctx.drawImage(video, 0, 0, tw, th);
            const hit = decodeCanvasWithJsQr(fullCanvas, fctx, tryContrastBoost);
            if (hit) {
              emitQr(hit);
            }
          }
        }
      };

      rafId = requestAnimationFrame(tick);
    };

    void startCamera();

    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
      stopStream();
    };
  }, [enabled, paused, cameraFacing, retryToken, stopStream, emitQr]);

  return (
    <section
      aria-labelledby="qr-scanner-heading"
      className="bg-white rounded-2xl border border-slate-200 p-6 sm:p-7 flex flex-col justify-between shadow-sm"
    >
      <div>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 mb-4">
          <h2
            id="qr-scanner-heading"
            className="font-display text-2xl font-bold text-slate-900 tracking-tight whitespace-nowrap"
          >
            QR Code Scanner
          </h2>

          {/* Front / Rear Camera Switcher + Torch */}
          <div className="flex items-center gap-2 shrink-0">
            {torchSupported && status === 'active' && (
              <button
                type="button"
                onClick={() => void handleToggleTorch()}
                aria-label={torchEnabled ? 'Turn off flashlight' : 'Turn on flashlight'}
                aria-pressed={torchEnabled}
                className={`min-w-[40px] min-h-[40px] px-2.5 rounded-xl border text-xs font-semibold inline-flex items-center justify-center transition-colors ${
                  torchEnabled
                    ? 'border-[#F26522] bg-[#F26522]/10 text-[#C2410C]'
                    : 'border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700'
                }`}
              >
                <Flashlight className="w-4 h-4" aria-hidden="true" />
              </button>
            )}

            <label htmlFor="camera-facing-select" className="sr-only">
              Select camera
            </label>
            <div className="relative flex items-center">
              <Camera
                className="w-4 h-4 text-[#173B8F] absolute left-3 pointer-events-none"
                aria-hidden="true"
              />
              <select
                id="camera-facing-select"
                value={cameraFacing}
                disabled={!enabled}
                onChange={(e) => onChangeCameraFacing(e.target.value as CameraFacing)}
                className="min-h-[40px] pl-9 pr-8 py-1.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-50 text-xs sm:text-sm font-medium text-slate-700 focus:outline-none focus:border-[#173B8F] transition-colors"
              >
                {CAMERA_FACING_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {/* Camera Viewfinder Box */}
        <div
          className="relative aspect-[4/3] w-full rounded-xl bg-[#0D1B3E] overflow-hidden border border-slate-800"
          data-scanner-status={status}
          data-scanner-engine={engineLabel}
        >
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-200 ${
              mirrorCamera ? '-scale-x-100' : ''
            } ${status === 'active' ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
          />

          {/* Wide Reticle Guide */}
          {status === 'active' && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <div className="w-[62%] max-w-[260px] aspect-square relative">
                <span className="absolute top-0 left-0 w-8 h-8 border-t-4 border-l-4 border-[#F26522] rounded-tl-lg" />
                <span className="absolute top-0 right-0 w-8 h-8 border-t-4 border-r-4 border-[#F26522] rounded-tr-lg" />
                <span className="absolute bottom-0 left-0 w-8 h-8 border-b-4 border-l-4 border-[#F26522] rounded-bl-lg" />
                <span className="absolute bottom-0 right-0 w-8 h-8 border-b-4 border-r-4 border-[#F26522] rounded-br-lg" />
                <div
                  className="absolute inset-x-2 top-2 h-0.5 bg-[#F26522] shadow-[0_0_12px_2px_rgba(242,101,34,0.8)] animate-scan-sweep"
                  aria-hidden="true"
                />
              </div>
            </div>
          )}

          {/* Starting State */}
          {status === 'starting' && (
            <div className="absolute inset-0 z-10 flex items-center justify-center p-6">
              <div className="text-center text-white space-y-2 max-w-xs">
                <Camera className="w-10 h-10 text-[#F26522] mx-auto" aria-hidden="true" />
                <p className="text-sm font-semibold">Starting Camera Scanner...</p>
                <p className="text-xs text-slate-300">
                  Hold your QR pass up once the camera opens.
                </p>
              </div>
            </div>
          )}

          {/* Disabled in Admin Settings State */}
          {status === 'disabled' && (
            <div
              className="absolute inset-0 z-10 flex items-center justify-center p-6"
              data-testid="scanner-disabled-state"
            >
              <div className="text-center text-white max-w-xs space-y-2.5">
                <div className="w-12 h-12 rounded-xl bg-white/10 text-slate-300 flex items-center justify-center mx-auto">
                  <VideoOff className="w-6 h-6" aria-hidden="true" />
                </div>
                <p className="text-base font-semibold">Camera Scanner Off</p>
                <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
                  Turned off in Admin Settings. Enter your member number on the keypad to check in.
                </p>
              </div>
            </div>
          )}

          {/* Permission Blocked / Unavailable Fallback */}
          {status === 'error' && errorInfo && (
            <div
              role="alert"
              className="absolute inset-0 z-10 flex items-center justify-center p-6"
              data-testid="scanner-fallback-alert"
            >
              <div className="text-center text-white max-w-sm space-y-3">
                <div className="w-12 h-12 rounded-xl bg-[#F26522]/15 text-[#F26522] flex items-center justify-center mx-auto">
                  <CameraOff className="w-6 h-6" aria-hidden="true" />
                </div>
                <p className="text-base font-semibold">{errorInfo.title}</p>
                <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
                  {errorInfo.detail}
                </p>
                <button
                  type="button"
                  onClick={() => setRetryToken((t) => t + 1)}
                  className="min-h-[42px] px-4 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-2 transition-colors"
                >
                  <RefreshCw className="w-4 h-4" aria-hidden="true" />
                  <span>Retry Camera</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Scanner Status Footer + Photo Fallback */}
      <div className="mt-4 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm text-slate-600">
          <span>
            {status === 'active'
              ? 'Scanner active — hold QR pass anywhere in view'
              : status === 'disabled'
                ? 'Camera scanner disabled by admin'
                : status === 'starting'
                  ? 'Connecting to camera...'
                  : 'Use manual keypad, retry, or scan a photo'}
          </span>

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={(e) => void handlePhotoSelected(e)}
            className="sr-only"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="min-h-[36px] px-3 py-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
          >
            <ImagePlus className="w-3.5 h-3.5 text-[#173B8F]" aria-hidden="true" />
            <span>Scan Photo</span>
          </button>
        </div>

        {photoScanMessage && (
          <p role="alert" className="text-xs font-medium text-red-600">
            {photoScanMessage}
          </p>
        )}
      </div>
    </section>
  );
}
