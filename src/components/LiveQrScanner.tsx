import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  CameraOff,
  CheckCircle2,
  Flashlight,
  Lock,
  RefreshCw,
  SwitchCamera,
  VideoOff,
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
}

interface ExtendedTrackConstraintSet extends MediaTrackConstraintSet {
  torch?: boolean;
  focusMode?: string;
  exposureMode?: string;
  whiteBalanceMode?: string;
}

interface LiveQrScannerProps {
  enabled: boolean;
  paused: boolean;
  cameraFacing: CameraFacing;
  mirrorCamera: boolean;
  cameraSelectUnlocked: boolean;
  onRequestUnlockCamera: () => void;
  onLockCamera: () => void;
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
        'Allow camera permissions in your browser settings or use the member keypad.',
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
        'No usable camera was detected on this device. Retry below or use the member keypad.',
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
      'Unable to start the live camera feed. Retry below or use the member keypad.',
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
  cameraSelectUnlocked,
  onRequestUnlockCamera,
  onLockCamera,
  onChangeCameraFacing,
  onQrDetected,
}: LiveQrScannerProps) {
  const [status, setStatus] = useState<ScannerStatus>(enabled ? 'starting' : 'disabled');
  const [errorInfo, setErrorInfo] = useState<CameraErrorInfo | null>(null);
  const [lastDetectedLabel, setLastDetectedLabel] = useState('');
  const [confirmingFlash, setConfirmingFlash] = useState(false);
  const [videoSizeLabel, setVideoSizeLabel] = useState('');
  const [cameras, setCameras] = useState<CameraDeviceOption[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchEnabled, setTorchEnabled] = useState(false);
  const [retryToken, setRetryToken] = useState(0);

  const videoRef = useRef<HTMLVideoElement>(null);
  const fullCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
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
  const confirmFlashTimerRef = useRef<number | null>(null);
  const onQrDetectedRef = useRef(onQrDetected);
  onQrDetectedRef.current = onQrDetected;

  // Reset duplicate guard and consensus buffer whenever scanner unpauses after a check-in resets
  useEffect(() => {
    if (!paused) {
      lastEmitRef.current = null;
      consensusRef.current = null;
      liveReadyAtRef.current = Date.now() + 350;
      setLastDetectedLabel('');
      setConfirmingFlash(false);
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
   * single-frame false positives by requiring 2 matching detections across separate
   * video frames (or 2 different engines agreeing) within 2.5s.
   */
  const registerLiveDetection = useCallback(
    (rawValue: string, engine: QrDecodeEngine): boolean => {
      const cleaned = isCleanQrText(rawValue);
      if (!cleaned) return false;
      const now = Date.now();
      if (now < liveReadyAtRef.current) return false;

      const cur = consensusRef.current;
      if (!cur || cur.value !== cleaned || now - cur.firstAt > 2500) {
        consensusRef.current = {
          value: cleaned,
          hits: 1,
          engines: new Set([engine]),
          firstAt: now,
          lastAt: now,
        };
        setConfirmingFlash(true);
        if (confirmFlashTimerRef.current) {
          window.clearTimeout(confirmFlashTimerRef.current);
        }
        confirmFlashTimerRef.current = window.setTimeout(() => {
          setConfirmingFlash(false);
        }, 700);
        return false;
      }

      // Require distinct frames when the same engine repeats
      if (now - cur.lastAt < 50 && cur.engines.has(engine)) {
        return false;
      }

      cur.hits += 1;
      cur.engines.add(engine);
      cur.lastAt = now;

      if (cur.engines.size >= 2 || cur.hits >= 2) {
        consensusRef.current = null;
        setConfirmingFlash(false);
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
      if (confirmFlashTimerRef.current) {
        window.clearTimeout(confirmFlashTimerRef.current);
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

  const handleFlipCamera = () => {
    if (!cameraSelectUnlocked) {
      onRequestUnlockCamera();
      return;
    }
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
    if (!cameraSelectUnlocked) {
      onRequestUnlockCamera();
      return;
    }
    if (value === 'facing:environment' || value === 'facing:user') {
      setSelectedDeviceId('');
      onChangeCameraFacing(value === 'facing:user' ? 'user' : 'environment');
      return;
    }
    setSelectedDeviceId(value);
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
    let stickyMode: 'full' | 'crop' | null = null;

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

      // 1. Hardware-accelerated BarcodeDetector (Chrome/Android) with timeout & box guard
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
              !isValidQrBox(first.boundingBox.width, first.boundingBox.height, 36, 2.4)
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

      // 2. Fast iPad-friendly dual-engine pass (jsQR every frame + ZXing every 2nd frame, NO adaptive noise pass)
      try {
        const useCrop = stickyMode ? stickyMode === 'crop' : frameIndex % 2 === 1;
        const tryZxing = Boolean(stickyMode) || frameIndex % 2 === 0;

        if (useCrop) {
          // Wide 75% center crop keeps close & slightly off-center QRs inside view
          const cropSide = Math.round(Math.min(vw, vh) * 0.75);
          const sx = Math.round((vw - cropSide) / 2);
          const sy = Math.round((vh - cropSide) / 2);
          const targetSize = Math.min(560, cropSide);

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
            if (hit) {
              const confirmed = registerLiveDetection(hit.text, hit.engine);
              stickyMode = confirmed ? null : 'crop';
              scheduleNext(confirmed ? 220 : 65);
              return;
            }
          }
        } else {
          // Full frame capped at 720px for fast Safari/iPadOS decoding
          const maxWidth = 720;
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
            if (hit) {
              const confirmed = registerLiveDetection(hit.text, hit.engine);
              stickyMode = confirmed ? null : 'full';
              scheduleNext(confirmed ? 220 : 65);
              return;
            }
          }
        }
        stickyMode = null;
      } catch {
        stickyMode = null;
      }

      scheduleNext(75);
    };

    const startCamera = async () => {
      setStatus('starting');
      setErrorInfo(null);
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
      video.playsInline = true;
      video.muted = true;
      video.autoplay = true;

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

      const updateSizeLabel = () => {
        if (!cancelled && currentRun === runIdRef.current && video.videoWidth > 0) {
          setVideoSizeLabel(`${video.videoWidth}×${video.videoHeight}`);
        }
      };
      updateSizeLabel();
      video.onloadedmetadata = updateSizeLabel;
      video.onloadeddata = updateSizeLabel;
      video.onresize = updateSizeLabel;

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

          {/* Camera Switcher (Admin PIN Protected) + Torch */}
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

            {cameraSelectUnlocked ? (
              <>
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
                    className="min-h-[40px] max-w-[180px] pl-9 pr-7 py-1.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-50 text-xs sm:text-sm font-medium text-slate-700 focus:outline-none focus:border-[#173B8F] transition-colors truncate"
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

                <button
                  type="button"
                  onClick={onLockCamera}
                  aria-label="Lock camera selector"
                  title="Lock camera selector"
                  className="min-w-[40px] min-h-[40px] px-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-600 inline-flex items-center justify-center transition-colors"
                >
                  <Lock className="w-4 h-4" aria-hidden="true" />
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={!enabled}
                onClick={onRequestUnlockCamera}
                aria-label="Unlock camera selector"
                className="min-h-[40px] px-3 py-1.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-50 text-xs sm:text-sm font-medium text-slate-700 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
              >
                <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true" />
                <span>Select Camera</span>
              </button>
            )}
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
                    isDetectedFlash
                      ? 'border-emerald-400'
                      : confirmingFlash
                        ? 'border-amber-300'
                        : 'border-[#F26522]'
                  }`}
                />
                <span
                  className={`absolute top-0 right-0 w-8 h-8 border-t-4 border-r-4 rounded-tr-lg transition-colors ${
                    isDetectedFlash
                      ? 'border-emerald-400'
                      : confirmingFlash
                        ? 'border-amber-300'
                        : 'border-[#F26522]'
                  }`}
                />
                <span
                  className={`absolute bottom-0 left-0 w-8 h-8 border-b-4 border-l-4 rounded-bl-lg transition-colors ${
                    isDetectedFlash
                      ? 'border-emerald-400'
                      : confirmingFlash
                        ? 'border-amber-300'
                        : 'border-[#F26522]'
                  }`}
                />
                <span
                  className={`absolute bottom-0 right-0 w-8 h-8 border-b-4 border-r-4 rounded-br-lg transition-colors ${
                    isDetectedFlash
                      ? 'border-emerald-400'
                      : confirmingFlash
                        ? 'border-amber-300'
                        : 'border-[#F26522]'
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
              {!isDetectedFlash && confirmingFlash && (
                <div className="absolute bottom-3 inset-x-0 flex justify-center px-3">
                  <div className="px-3 py-1 rounded-lg bg-amber-500/90 text-slate-950 text-xs font-semibold shadow-lg">
                    Hold steady...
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
      </div>

      {/* Scanner Status Footer */}
      <div className="mt-4 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm text-slate-600">
          <span>
            {status === 'active'
              ? `Scanning live${videoSizeLabel ? ` (${videoSizeLabel})` : ''} · hold QR flat`
              : status === 'disabled'
                ? 'Camera scanner disabled by admin'
                : status === 'starting'
                  ? 'Connecting to camera...'
                  : 'Use manual keypad or retry camera'}
          </span>
        </div>

        {status === 'active' &&
          (cameraFacing === 'user' ||
            cameras
              .find((c) => c.deviceId === selectedDeviceId)
              ?.label.toLowerCase()
              .includes('front')) && (
            <p className="text-xs font-medium text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
              Front camera has fixed focus on most iPads/phones. Unlock camera selection above to switch to Rear Camera, or hold the QR about 1.5–2 ft away.
            </p>
          )}
      </div>
    </section>
  );
}
