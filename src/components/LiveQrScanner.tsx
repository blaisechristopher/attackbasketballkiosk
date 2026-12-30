import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  CameraOff,
  CheckCircle2,
  Flashlight,
  ImagePlus,
  RefreshCw,
  SwitchCamera,
  VideoOff,
  ZoomIn,
} from 'lucide-react';
import { CAMERA_FACING_OPTIONS, CameraFacing } from '../utils/checkinLogic';
import {
  QrDecodeEngine,
  decodeRgbaBestEffort,
  isCleanQrText,
  isValidQrBox,
} from '../utils/qrDecode';

interface BarcodeDetectorLike {
  detect: (
    source: HTMLVideoElement | HTMLCanvasElement | ImageBitmap
  ) => Promise<Array<{ rawValue?: string; boundingBox?: { width: number; height: number } }>>;
}

interface BarcodeDetectorConstructorLike {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

interface ExtendedTrackCapabilities extends MediaTrackCapabilities {
  torch?: boolean;
  focusMode?: string[];
  exposureMode?: string[];
  whiteBalanceMode?: string[];
  zoom?: { min: number; max: number; step?: number };
}

interface ExtendedTrackConstraintSet extends MediaTrackConstraintSet {
  torch?: boolean;
  focusMode?: string;
  exposureMode?: string;
  whiteBalanceMode?: string;
  zoom?: number;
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

interface CameraDeviceOption {
  deviceId: string;
  label: string;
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
        'Allow camera permissions in your browser settings, tap Scan Photo, or use the member keypad.',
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

async function requestCameraStream(
  facing: CameraFacing,
  preferredDeviceId: string
): Promise<MediaStream> {
  const attempts: MediaStreamConstraints[] = [];

  if (preferredDeviceId) {
    attempts.push(
      {
        audio: false,
        video: {
          deviceId: { exact: preferredDeviceId },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
      },
      {
        audio: false,
        video: {
          deviceId: { exact: preferredDeviceId },
        },
      }
    );
  }

  attempts.push(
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
        facingMode: { ideal: facing },
        width: { ideal: 640 },
        height: { ideal: 480 },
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
    }
  );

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

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      }
    );
  });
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
  const [lastDetectedLabel, setLastDetectedLabel] = useState('');
  const [videoSizeLabel, setVideoSizeLabel] = useState('');
  const [cameras, setCameras] = useState<CameraDeviceOption[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchEnabled, setTorchEnabled] = useState(false);
  const [zoomRange, setZoomRange] = useState<{ min: number; max: number; step: number } | null>(
    null
  );
  const [zoomValue, setZoomValue] = useState(1);
  const [retryToken, setRetryToken] = useState(0);

  const videoRef = useRef<HTMLVideoElement>(null);
  const fullCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const runIdRef = useRef(0);
  const lastEmitRef = useRef<{ value: string; at: number } | null>(null);
  const consensusRef = useRef<{
    value: string;
    hits: number;
    engines: Set<QrDecodeEngine>;
    firstAt: number;
    lastAt: number;
  } | null>(null);
  const liveReadyAtRef = useRef(0);
  const detectedFlashTimerRef = useRef<number | null>(null);
  const onQrDetectedRef = useRef(onQrDetected);
  onQrDetectedRef.current = onQrDetected;

  // Reset duplicate guard and consensus buffer whenever scanner unpauses after a check-in resets
  useEffect(() => {
    if (!paused) {
      lastEmitRef.current = null;
      consensusRef.current = null;
      liveReadyAtRef.current = Date.now() + 450;
      setLastDetectedLabel('');
    }
  }, [paused]);

  const emitQr = useCallback((value: string) => {
    const cleaned = value.trim();
    if (!cleaned) return;
    const now = Date.now();
    const prev = lastEmitRef.current;
    if (prev && prev.value === cleaned && now - prev.at < 1200) {
      return;
    }
    lastEmitRef.current = { value: cleaned, at: now };

    setLastDetectedLabel(cleaned.slice(0, 28));
    if (detectedFlashTimerRef.current) {
      window.clearTimeout(detectedFlashTimerRef.current);
    }
    detectedFlashTimerRef.current = window.setTimeout(() => {
      setLastDetectedLabel('');
    }, 1800);

    onQrDetectedRef.current(cleaned);
  }, []);

  /**
   * Prevents textured backgrounds (rugs, carpet, jerseys) from triggering random
   * single-frame false positives by requiring either 3 matching frames from the
   * same engine or 2 different engines agreeing within 1.2s.
   */
  const registerLiveDetection = useCallback(
    (rawValue: string, engine: QrDecodeEngine): boolean => {
      const cleaned = isCleanQrText(rawValue);
      if (!cleaned) return false;
      const now = Date.now();
      if (now < liveReadyAtRef.current) return false;

      const cur = consensusRef.current;
      if (!cur || cur.value !== cleaned || now - cur.firstAt > 1200) {
        consensusRef.current = {
          value: cleaned,
          hits: 1,
          engines: new Set([engine]),
          firstAt: now,
          lastAt: now,
        };
        return false;
      }

      // Avoid double-counting within the same instant from overlapping calls
      if (now - cur.lastAt < 40 && cur.engines.has(engine)) {
        return false;
      }

      cur.hits += 1;
      cur.engines.add(engine);
      cur.lastAt = now;

      if (cur.engines.size >= 2 || cur.hits >= 3) {
        consensusRef.current = null;
        emitQr(cleaned);
        return true;
      }
      return false;
    },
    [emitQr]
  );

  useEffect(() => {
    return () => {
      if (detectedFlashTimerRef.current) {
        window.clearTimeout(detectedFlashTimerRef.current);
      }
    };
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
    setZoomRange(null);
    setVideoSizeLabel('');
  }, []);

  const refreshCameraList = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = devices
        .filter((d) => d.kind === 'videoinput' && d.deviceId)
        .map((d, index) => ({
          deviceId: d.deviceId,
          label: d.label || `Camera ${index + 1}`,
        }));
      setCameras(videoInputs);
    } catch {
      // Ignore device enumeration errors
    }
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

  const handleZoomChange = async (nextZoom: number) => {
    setZoomValue(nextZoom);
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !zoomRange) return;
    try {
      await track.applyConstraints({
        advanced: [{ zoom: nextZoom } as ExtendedTrackConstraintSet],
      });
    } catch {
      // Ignore if device refuses zoom update
    }
  };

  const handleFlipCamera = () => {
    if (cameras.length >= 2) {
      const activeIdx = cameras.findIndex((c) => c.deviceId === selectedDeviceId);
      const next = cameras[(activeIdx + 1) % cameras.length];
      if (next) {
        setSelectedDeviceId(next.deviceId);
        return;
      }
    }
    setSelectedDeviceId('');
    onChangeCameraFacing(cameraFacing === 'environment' ? 'user' : 'environment');
  };

  const handleCameraSelectChange = (value: string) => {
    if (value === 'facing:environment' || value === 'facing:user') {
      setSelectedDeviceId('');
      onChangeCameraFacing(value === 'facing:user' ? 'user' : 'environment');
      return;
    }
    setSelectedDeviceId(value);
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

      const maxDim = 1400;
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
          const hits = await withTimeout(detector.detect(canvas), 1200);
          const raw = hits[0]?.rawValue?.trim();
          if (raw) {
            emitQr(raw);
            return;
          }
        } catch {
          // Fall through to bundled decoders
        }
      }

      const fullData = ctx.getImageData(0, 0, width, height);
      const hit = decodeRgbaBestEffort(fullData.data, width, height, {
        mode: 'photo',
        tryAdaptive: true,
        tryZxing: true,
      });
      if (hit) {
        emitQr(hit.text);
        return;
      }

      // Also try a tight center crop in case the QR is small in the photo
      const cropSide = Math.round(Math.min(width, height) * 0.65);
      if (cropSide >= 64) {
        const sx = Math.round((width - cropSide) / 2);
        const sy = Math.round((height - cropSide) / 2);
        const cropped = ctx.getImageData(sx, sy, cropSide, cropSide);
        const cropHit = decodeRgbaBestEffort(cropped.data, cropSide, cropSide, {
          mode: 'photo',
          tryAdaptive: true,
          tryZxing: true,
        });
        if (cropHit) {
          emitQr(cropHit.text);
          return;
        }
      }

      setPhotoScanMessage(
        'No QR code found in that image. Try getting closer or enter the member number.'
      );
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
    let loopTimer: number | null = null;
    let frameIndex = 0;
    let detectingNative = false;

    const scheduleNext = (delayMs: number) => {
      if (cancelled || currentRun !== runIdRef.current) return;
      loopTimer = window.setTimeout(scanTick, delayMs);
    };

    let nativeDetector: BarcodeDetectorLike | null = null;

    const scanTick = () => {
      if (cancelled || currentRun !== runIdRef.current) return;
      const video = videoRef.current;
      if (!video || video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
        scheduleNext(120);
        return;
      }

      const vw = video.videoWidth;
      const vh = video.videoHeight;
      frameIndex += 1;

      // 1. Hardware-accelerated BarcodeDetector with timeout & bounding-box guard
      if (nativeDetector && !detectingNative) {
        detectingNative = true;
        withTimeout(nativeDetector.detect(video), 1000)
          .then((hits) => {
            if (cancelled || currentRun !== runIdRef.current) return;
            const first = hits[0];
            if (!first) return;
            const raw = isCleanQrText(first.rawValue);
            if (!raw) return;
            if (
              first.boundingBox &&
              !isValidQrBox(first.boundingBox.width, first.boundingBox.height, 48, 2.3)
            ) {
              return;
            }
            registerLiveDetection(raw, 'native');
          })
          .catch(() => {
            // Native detector unavailable or timed out — jsQR + ZXing still run below
          })
          .finally(() => {
            detectingNative = false;
          });
      }

      // 2. Strict live dual-engine pass (jsQR every frame + ZXing HybridBinarizer, NO adaptive noise pass)
      try {
        const passMode = frameIndex % 3; // 0: full frame, 1: 62% crop, 2: 45% tight crop
        const tryZxing = frameIndex % 2 === 0;

        if (passMode !== 0) {
          // Alternating center crops stay sharp without choking phone CPUs
          const cropRatio = passMode === 1 ? 0.62 : 0.45;
          const cropCap = passMode === 1 ? 640 : 560;
          const cropSide = Math.round(Math.min(vw, vh) * cropRatio);
          const sx = Math.round((vw - cropSide) / 2);
          const sy = Math.round((vh - cropSide) / 2);
          const targetSize = Math.min(cropCap, cropSide);

          if (!cropCanvasRef.current) {
            cropCanvasRef.current = document.createElement('canvas');
          }
          const cropCanvas = cropCanvasRef.current;
          if (cropCanvas.width !== targetSize || cropCanvas.height !== targetSize) {
            cropCanvas.width = targetSize;
            cropCanvas.height = targetSize;
          }
          const cctx = cropCanvas.getContext('2d', { willReadFrequently: true });
          if (cctx) {
            cctx.drawImage(video, sx, sy, cropSide, cropSide, 0, 0, targetSize, targetSize);
            const imgData = cctx.getImageData(0, 0, targetSize, targetSize);
            const hit = decodeRgbaBestEffort(imgData.data, targetSize, targetSize, {
              mode: 'live',
              tryAdaptive: false,
              tryZxing,
            });
            if (hit && registerLiveDetection(hit.text, hit.engine)) {
              scheduleNext(180);
              return;
            }
          }
        } else {
          // Full frame up to 840px wide so even off-center or large QR passes stay sharp
          const maxWidth = 840;
          const scale = Math.min(1, maxWidth / vw);
          const tw = Math.max(1, Math.round(vw * scale));
          const th = Math.max(1, Math.round(vh * scale));

          if (!fullCanvasRef.current) {
            fullCanvasRef.current = document.createElement('canvas');
          }
          const fullCanvas = fullCanvasRef.current;
          if (fullCanvas.width !== tw || fullCanvas.height !== th) {
            fullCanvas.width = tw;
            fullCanvas.height = th;
          }
          const fctx = fullCanvas.getContext('2d', { willReadFrequently: true });
          if (fctx) {
            fctx.drawImage(video, 0, 0, tw, th);
            const imgData = fctx.getImageData(0, 0, tw, th);
            const hit = decodeRgbaBestEffort(imgData.data, tw, th, {
              mode: 'live',
              tryAdaptive: false,
              tryZxing,
            });
            if (hit && registerLiveDetection(hit.text, hit.engine)) {
              scheduleNext(180);
              return;
            }
          }
        }
      } catch {
        // Keep scanning loop alive across unexpected frame read errors
      }

      scheduleNext(85);
    };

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
        stream = await requestCameraStream(cameraFacing, selectedDeviceId);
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
          if (caps.zoom && caps.zoom.max > caps.zoom.min) {
            const step = caps.zoom.step && caps.zoom.step > 0 ? caps.zoom.step : 0.1;
            const initialZoom = Math.min(caps.zoom.max, Math.max(caps.zoom.min, 1));
            setZoomRange({ min: caps.zoom.min, max: caps.zoom.max, step });
            setZoomValue(initialZoom);
          }

          const tuning: ExtendedTrackConstraintSet = {};
          if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
            tuning.focusMode = 'continuous';
          }
          if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous')) {
            tuning.exposureMode = 'continuous';
          }
          if (
            Array.isArray(caps.whiteBalanceMode) &&
            caps.whiteBalanceMode.includes('continuous')
          ) {
            tuning.whiteBalanceMode = 'continuous';
          }
          if (Object.keys(tuning).length > 0) {
            await track.applyConstraints({ advanced: [tuning] });
          }
        } catch {
          // Optional camera tuning; ignore unsupported errors
        }
      }

      // Now that permission is granted, enumerate real cameras with labels
      void refreshCameraList();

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

      if (video.videoWidth > 0 && video.videoHeight > 0) {
        setVideoSizeLabel(`${video.videoWidth}×${video.videoHeight}`);
      } else {
        video.onloadedmetadata = () => {
          if (!cancelled && currentRun === runIdRef.current && video.videoWidth > 0) {
            setVideoSizeLabel(`${video.videoWidth}×${video.videoHeight}`);
          }
        };
      }

      nativeDetector = await createNativeQrDetector();
      if (!cancelled && currentRun === runIdRef.current) {
        setStatus('active');
        scheduleNext(80);
      }
    };

    void startCamera();

    return () => {
      cancelled = true;
      if (loopTimer !== null) window.clearTimeout(loopTimer);
      stopStream();
    };
  }, [
    enabled,
    paused,
    cameraFacing,
    selectedDeviceId,
    retryToken,
    stopStream,
    registerLiveDetection,
    refreshCameraList,
  ]);

  const selectValue = selectedDeviceId || `facing:${cameraFacing}`;
  const isDetectedFlash = Boolean(lastDetectedLabel);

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

          {/* Camera Switcher + Torch */}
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

            {status === 'active' && (
              <button
                type="button"
                onClick={handleFlipCamera}
                aria-label="Switch camera"
                title="Switch camera"
                className="min-w-[40px] min-h-[40px] px-2.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 inline-flex items-center justify-center transition-colors"
              >
                <SwitchCamera className="w-4 h-4" aria-hidden="true" />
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
                value={selectValue}
                disabled={!enabled}
                onChange={(e) => handleCameraSelectChange(e.target.value)}
                className="min-h-[40px] max-w-[200px] pl-9 pr-7 py-1.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-50 text-xs sm:text-sm font-medium text-slate-700 focus:outline-none focus:border-[#173B8F] transition-colors truncate"
              >
                {cameras.length > 0
                  ? cameras.map((cam) => (
                      <option key={cam.deviceId} value={cam.deviceId}>
                        {cam.label}
                      </option>
                    ))
                  : CAMERA_FACING_OPTIONS.map((opt) => (
                      <option key={opt.id} value={`facing:${opt.id}`}>
                        {opt.label}
                      </option>
                    ))}
                {cameras.length > 0 && (
                  <>
                    <option value="facing:environment">Auto: Rear Camera</option>
                    <option value="facing:user">Auto: Front Camera</option>
                  </>
                )}
              </select>
            </div>
          </div>
        </div>

        {/* Camera Viewfinder Box */}
        <div
          className="relative aspect-[4/3] w-full rounded-xl bg-[#0D1B3E] overflow-hidden border border-slate-800"
          data-scanner-status={status}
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

          {/* Wide Reticle Guide + Instant Scan Confirmation */}
          {status === 'active' && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <div className="w-[68%] max-w-[280px] aspect-square relative">
                <span
                  className={`absolute top-0 left-0 w-8 h-8 border-t-4 border-l-4 rounded-tl-lg transition-colors ${
                    isDetectedFlash ? 'border-emerald-400' : 'border-[#F26522]'
                  }`}
                />
                <span
                  className={`absolute top-0 right-0 w-8 h-8 border-t-4 border-r-4 rounded-tr-lg transition-colors ${
                    isDetectedFlash ? 'border-emerald-400' : 'border-[#F26522]'
                  }`}
                />
                <span
                  className={`absolute bottom-0 left-0 w-8 h-8 border-b-4 border-l-4 rounded-bl-lg transition-colors ${
                    isDetectedFlash ? 'border-emerald-400' : 'border-[#F26522]'
                  }`}
                />
                <span
                  className={`absolute bottom-0 right-0 w-8 h-8 border-b-4 border-r-4 rounded-br-lg transition-colors ${
                    isDetectedFlash ? 'border-emerald-400' : 'border-[#F26522]'
                  }`}
                />
                {!isDetectedFlash && (
                  <div
                    className="absolute inset-x-2 top-2 h-0.5 bg-[#F26522] shadow-[0_0_12px_2px_rgba(242,101,34,0.8)] animate-scan-sweep"
                    aria-hidden="true"
                  />
                )}
              </div>

              {isDetectedFlash && (
                <div className="absolute bottom-3 inset-x-0 flex justify-center px-3">
                  <div className="px-3.5 py-1.5 rounded-lg bg-emerald-600/95 text-white text-xs font-semibold inline-flex items-center gap-1.5 shadow-lg">
                    <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span className="font-mono">Detected: {lastDetectedLabel}</span>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Starting State */}
          {status === 'starting' && (
            <div className="absolute inset-0 z-10 flex items-center justify-center p-6">
              <div className="text-center text-white space-y-2 max-w-xs">
                <Camera className="w-10 h-10 text-[#F26522] mx-auto" aria-hidden="true" />
                <p className="text-sm font-semibold">Starting Camera Scanner...</p>
                <p className="text-xs text-slate-300">
                  Hold your QR pass steady once the camera opens.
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

        {/* Zoom slider when device camera supports hardware/digital zoom */}
        {status === 'active' && zoomRange && (
          <div className="mt-3 flex items-center gap-3 text-xs text-slate-600">
            <ZoomIn className="w-4 h-4 text-[#173B8F] shrink-0" aria-hidden="true" />
            <label htmlFor="qr-camera-zoom" className="font-medium shrink-0">
              Zoom
            </label>
            <input
              id="qr-camera-zoom"
              type="range"
              min={zoomRange.min}
              max={Math.min(zoomRange.max, 4)}
              step={zoomRange.step}
              value={zoomValue}
              onChange={(e) => void handleZoomChange(Number(e.target.value))}
              className="flex-1 accent-[#173B8F]"
            />
            <span className="font-mono tabular-nums w-9 text-right">
              {zoomValue.toFixed(1)}×
            </span>
          </div>
        )}
      </div>

      {/* Scanner Status Footer + Photo Fallback */}
      <div className="mt-4 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm text-slate-600">
          <span>
            {status === 'active'
              ? `Scanning live${videoSizeLabel ? ` (${videoSizeLabel})` : ''} · hold QR flat`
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
