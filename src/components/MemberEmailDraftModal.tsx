import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Mail,
  RefreshCw,
  X,
} from 'lucide-react';
import { MemberRecord, sanitizeEmail } from '../utils/checkinLogic';
import {
  buildMailtoHref,
  buildMemberEmailDraft,
  buildMemberEmailEml,
  downloadEmlFile,
  getDefaultEmailVariantIndex,
} from '../utils/emailDraft';
import {
  QrPassStyle,
  copyMemberQrPassImage,
  downloadMemberQrPassPng,
  renderMemberQrPassToCanvas,
} from '../utils/qrPassMaker';

interface MemberEmailDraftModalProps {
  members: MemberRecord[];
  initialIndex: number;
  onSaveEmail: (member: MemberRecord, email: string) => Promise<void> | void;
  onClose: () => void;
}

export function MemberEmailDraftModal({
  members,
  initialIndex,
  onSaveEmail,
  onClose,
}: MemberEmailDraftModalProps) {
  const [currentIndex, setCurrentIndex] = useState(
    Math.max(0, Math.min(initialIndex, Math.max(0, members.length - 1)))
  );
  const member = members[currentIndex] ?? null;

  const [passStyle, setPassStyle] = useState<QrPassStyle>('card');
  const [toInput, setToInput] = useState('');
  const [subjectInput, setSubjectInput] = useState('');
  const [bodyInput, setBodyInput] = useState('');
  const [variantIdx, setVariantIdx] = useState(0);
  const [isReady, setIsReady] = useState(false);

  const [copiedTarget, setCopiedTarget] = useState<
    'to' | 'subject' | 'body' | 'image' | null
  >(null);
  const [savingEmail, setSavingEmail] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');

  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    setCurrentIndex(
      Math.max(0, Math.min(initialIndex, Math.max(0, members.length - 1)))
    );
  }, [initialIndex, members.length]);

  useEffect(() => {
    if (!member) return;
    const defaultVariant = getDefaultEmailVariantIndex(member.code);
    const draft = buildMemberEmailDraft(member, defaultVariant);
    setVariantIdx(defaultVariant);
    setToInput(draft.to);
    setSubjectInput(draft.subject);
    setBodyInput(draft.body);
    setCopiedTarget(null);
    setStatusMessage('');
    setErrorMessage('');
  }, [member?.id, member?.code]);

  useEffect(() => {
    if (!member) return;
    let cancelled = false;
    setIsReady(false);

    const draw = async () => {
      if (!canvasRef.current) return;
      try {
        const rendered = await renderMemberQrPassToCanvas(canvasRef.current, {
          memberCode: member.code,
          memberName: member.name,
          style: passStyle,
        });
        if (!cancelled) setIsReady(rendered);
      } catch {
        if (!cancelled) setIsReady(false);
      }
    };
    void draw();

    return () => {
      cancelled = true;
    };
  }, [member?.code, member?.name, passStyle]);

  useEffect(() => {
    if (!member) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [member, onClose]);

  if (!member) return null;

  const showCopied = (target: 'to' | 'subject' | 'body' | 'image', message: string) => {
    setErrorMessage('');
    setCopiedTarget(target);
    setStatusMessage(message);
    window.setTimeout(() => {
      setCopiedTarget((prev) => (prev === target ? null : prev));
    }, 2000);
  };

  const handleSwapWording = () => {
    const nextIdx = variantIdx + 1;
    const nextDraft = buildMemberEmailDraft(
      { ...member, email: toInput },
      nextIdx
    );
    setVariantIdx(nextDraft.variantIndex);
    setSubjectInput(nextDraft.subject);
    setBodyInput(nextDraft.body);
    setStatusMessage(`Switched to wording ${nextDraft.variantIndex + 1} of ${nextDraft.variantCount}.`);
  };

  const handleSaveEmailAddress = async () => {
    const trimmed = toInput.trim();
    const cleaned = sanitizeEmail(trimmed);
    if (trimmed && !cleaned) {
      setErrorMessage('Enter a valid email address or leave it blank.');
      return;
    }

    setErrorMessage('');
    setSavingEmail(true);
    try {
      await onSaveEmail(member, cleaned);
      setToInput(cleaned);
      setStatusMessage(
        cleaned ? `Saved ${cleaned} for ${member.name}.` : `Cleared email for ${member.name}.`
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Could not save email address.'
      );
    } finally {
      setSavingEmail(false);
    }
  };

  const handleCopyText = async (
    target: 'to' | 'subject' | 'body',
    text: string,
    label: string
  ) => {
    if (!text.trim()) {
      setErrorMessage(`Nothing in ${label} to copy yet.`);
      return;
    }
    try {
      await navigator.clipboard?.writeText(text);
      showCopied(target, `Copied ${label}.`);
    } catch {
      setErrorMessage('Clipboard access blocked by browser. Select and copy manually.');
    }
  };

  const handleCopyQrImage = async () => {
    if (!canvasRef.current || !isReady) return;
    const result = await copyMemberQrPassImage(canvasRef.current);
    if (result === 'copied') {
      showCopied('image', 'QR pass image copied. Paste it straight into your email.');
    } else {
      setErrorMessage(
        'Browser blocked image copy. Use Download PNG or Download Email Draft (.eml).'
      );
    }
  };

  const handleDownloadPng = async () => {
    if (!canvasRef.current || !isReady) return;
    setErrorMessage('');
    try {
      await downloadMemberQrPassPng(canvasRef.current, member.code, member.name);
      setStatusMessage(`Downloaded QR pass PNG for ${member.name}.`);
    } catch {
      setErrorMessage('Unable to download pass image.');
    }
  };

  const handleDownloadEml = () => {
    if (!canvasRef.current || !isReady) return;
    setErrorMessage('');
    try {
      const slug =
        member.name
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'player';
      const pngDataUrl = canvasRef.current.toDataURL('image/png');
      const attachmentName = `attack-pass-${slug}-${member.code}.png`;
      const eml = buildMemberEmailEml({
        to: toInput,
        subject: subjectInput,
        body: bodyInput,
        attachmentFilename: attachmentName,
        pngDataUrl,
      });
      downloadEmlFile(eml, `attack-email-${slug}-${member.code}.eml`);
      setStatusMessage('Downloaded email draft with QR code already attached.');
    } catch {
      setErrorMessage('Could not generate .eml draft file.');
    }
  };

  const emailDirty = sanitizeEmail(toInput) !== sanitizeEmail(member.email) || (toInput.trim() !== '' && !sanitizeEmail(toInput));

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="email-draft-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-3xl max-h-[92vh] overflow-y-auto bg-white rounded-2xl border border-slate-200 shadow-2xl">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-3 sticky top-0 bg-white z-10">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-[#173B8F]/10 text-[#173B8F] flex items-center justify-center shrink-0">
              <Mail className="w-5 h-5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2
                id="email-draft-modal-title"
                className="font-display text-2xl font-bold text-slate-900 truncate"
              >
                Email Draft for {member.name}
              </h2>
              <p className="text-xs text-slate-500 font-mono tabular-nums">
                Member #{member.code}
                {members.length > 1 ? ` · ${currentIndex + 1} of ${members.length}` : ''}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {members.length > 1 && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setCurrentIndex((i) => Math.max(0, i - 1))}
                  disabled={currentIndex === 0}
                  aria-label="Previous player"
                  className="min-w-[36px] min-h-[36px] rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-40 flex items-center justify-center text-slate-700"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setCurrentIndex((i) => Math.min(members.length - 1, i + 1))
                  }
                  disabled={currentIndex >= members.length - 1}
                  aria-label="Next player"
                  className="min-w-[36px] min-h-[36px] rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-40 flex items-center justify-center text-slate-700"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={onClose}
              aria-label="Close email draft modal"
              className="min-w-[40px] min-h-[40px] rounded-xl text-slate-500 hover:text-slate-900 hover:bg-slate-100 flex items-center justify-center transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-6 grid grid-cols-1 md:grid-cols-12 gap-6">
          {/* Left: Editable Copy-Paste Draft */}
          <div className="md:col-span-7 space-y-4">
            {/* To Field */}
            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <label
                  htmlFor="draft-email-to"
                  className="text-xs font-semibold text-slate-700"
                >
                  To
                </label>
                <div className="flex items-center gap-2">
                  {emailDirty && (
                    <button
                      type="button"
                      onClick={() => void handleSaveEmailAddress()}
                      disabled={savingEmail}
                      className="text-xs font-semibold text-[#173B8F] hover:underline disabled:opacity-50"
                    >
                      {savingEmail ? 'Saving...' : 'Save email'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleCopyText('to', toInput.trim(), 'email address')}
                    className="text-xs font-semibold text-slate-600 hover:text-slate-900 inline-flex items-center gap-1"
                  >
                    {copiedTarget === 'to' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>{copiedTarget === 'to' ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              </div>
              <input
                id="draft-email-to"
                type="email"
                value={toInput}
                onChange={(e) => {
                  setErrorMessage('');
                  setToInput(e.target.value);
                }}
                onBlur={() => {
                  if (emailDirty && sanitizeEmail(toInput)) {
                    void handleSaveEmailAddress();
                  }
                }}
                placeholder="player@email.com (optional)"
                className="w-full h-11 px-3.5 rounded-xl border border-slate-300 bg-slate-50 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#173B8F] focus:bg-white"
              />
            </div>

            {/* Subject Field */}
            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <label
                  htmlFor="draft-email-subject"
                  className="text-xs font-semibold text-slate-700"
                >
                  Subject
                </label>
                <button
                  type="button"
                  onClick={() =>
                    void handleCopyText('subject', subjectInput.trim(), 'subject')
                  }
                  className="text-xs font-semibold text-slate-600 hover:text-slate-900 inline-flex items-center gap-1"
                >
                  {copiedTarget === 'subject' ? (
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>{copiedTarget === 'subject' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
              <input
                id="draft-email-subject"
                type="text"
                value={subjectInput}
                onChange={(e) => setSubjectInput(e.target.value)}
                className="w-full h-11 px-3.5 rounded-xl border border-slate-300 bg-slate-50 text-sm text-slate-900 focus:outline-none focus:border-[#173B8F] focus:bg-white"
              />
            </div>

            {/* Message Body */}
            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <label
                  htmlFor="draft-email-body"
                  className="text-xs font-semibold text-slate-700"
                >
                  Message
                </label>
                <button
                  type="button"
                  onClick={handleSwapWording}
                  className="text-xs font-semibold text-[#173B8F] hover:text-[#112D70] inline-flex items-center gap-1"
                >
                  <RefreshCw className="w-3 h-3" aria-hidden="true" />
                  <span>Swap wording</span>
                </button>
              </div>
              <textarea
                id="draft-email-body"
                rows={8}
                value={bodyInput}
                onChange={(e) => setBodyInput(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 bg-slate-50 text-sm text-slate-900 leading-relaxed focus:outline-none focus:border-[#173B8F] focus:bg-white"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => void handleCopyText('body', bodyInput.trim(), 'message')}
                className="flex-1 min-w-[160px] min-h-[44px] px-4 py-2 rounded-xl bg-[#173B8F] hover:bg-[#112D70] text-white text-sm font-semibold inline-flex items-center justify-center gap-1.5 transition-colors"
              >
                {copiedTarget === 'body' ? (
                  <Check className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <Copy className="w-4 h-4" aria-hidden="true" />
                )}
                <span>{copiedTarget === 'body' ? 'Message Copied' : 'Copy Message'}</span>
              </button>

              <a
                href={buildMailtoHref({
                  to: toInput,
                  subject: subjectInput,
                  body: bodyInput,
                })}
                className="min-h-[44px] px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-sm font-semibold text-slate-700 inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
              >
                <ExternalLink className="w-4 h-4" aria-hidden="true" />
                <span>Open Mail App</span>
              </a>
            </div>
          </div>

          {/* Right: QR Code Attachment & One-Click Draft */}
          <div className="md:col-span-5 flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-xl">
              <button
                type="button"
                onClick={() => setPassStyle('card')}
                className={`min-h-[34px] px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                  passStyle === 'card'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Pass Card
              </button>
              <button
                type="button"
                onClick={() => setPassStyle('qr-only')}
                className={`min-h-[34px] px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                  passStyle === 'qr-only'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                QR Only
              </button>
            </div>

            <div className="max-w-[230px] w-full mx-auto rounded-2xl overflow-hidden border border-slate-200 bg-white shadow-sm">
              <canvas
                ref={canvasRef}
                aria-label={`QR pass attachment for ${member.name}`}
                className="w-full h-auto block"
              />
            </div>

            <div className="space-y-2 mt-1">
              <button
                type="button"
                onClick={() => void handleCopyQrImage()}
                disabled={!isReady}
                className="w-full min-h-[42px] px-3.5 py-2 rounded-xl bg-[#F26522] hover:bg-[#D95314] disabled:opacity-50 text-white text-sm font-semibold inline-flex items-center justify-center gap-1.5 transition-colors"
              >
                {copiedTarget === 'image' ? (
                  <Check className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <Copy className="w-4 h-4" aria-hidden="true" />
                )}
                <span>{copiedTarget === 'image' ? 'QR Image Copied' : 'Copy QR Image'}</span>
              </button>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => void handleDownloadPng()}
                  disabled={!isReady}
                  className="min-h-[40px] px-3 py-1.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-50 text-xs font-semibold text-slate-700 inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Save PNG</span>
                </button>

                <button
                  type="button"
                  onClick={handleDownloadEml}
                  disabled={!isReady}
                  className="min-h-[40px] px-3 py-1.5 rounded-xl border border-[#173B8F]/30 bg-[#173B8F]/5 hover:bg-[#173B8F]/10 disabled:opacity-50 text-xs font-semibold text-[#173B8F] inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  <Mail className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Email File</span>
                </button>
              </div>
              <p className="text-[11px] text-slate-500 text-center leading-snug">
                Paste the QR straight into Gmail, or open the downloaded Email File (.eml) with it already attached.
              </p>
            </div>
          </div>
        </div>

        {(errorMessage || statusMessage) && (
          <div className="px-6 py-3 border-t border-slate-100 bg-slate-50">
            {errorMessage && (
              <p role="alert" className="text-xs font-medium text-red-600 text-center">
                {errorMessage}
              </p>
            )}
            {statusMessage && (
              <p role="status" className="text-xs font-medium text-emerald-700 text-center">
                {statusMessage}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
