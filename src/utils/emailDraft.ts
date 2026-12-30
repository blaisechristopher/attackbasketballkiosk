import { MemberRecord, sanitizeEmail, sanitizeMemberCode } from './checkinLogic';

export interface MemberEmailDraft {
  to: string;
  subject: string;
  body: string;
  variantIndex: number;
  variantCount: number;
}

export const EMAIL_VARIANT_COUNT = 3;

function stripDashes(value: string): string {
  return value.replace(/[-–—]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function getFirstName(fullName: string): string {
  const cleaned = stripDashes(fullName);
  if (!cleaned) return 'there';
  return cleaned.split(' ')[0] || 'there';
}

export function getDefaultEmailVariantIndex(code: string): number {
  let sum = 0;
  for (let i = 0; i < code.length; i += 1) {
    sum += code.charCodeAt(i);
  }
  return sum % EMAIL_VARIANT_COUNT;
}

export function buildMemberEmailDraft(
  member: Pick<MemberRecord, 'name' | 'code' | 'email'>,
  variantIndex?: number
): MemberEmailDraft {
  const firstName = getFirstName(member.name);
  const code = sanitizeMemberCode(member.code);
  const to = sanitizeEmail(member.email);
  const idx =
    typeof variantIndex === 'number'
      ? ((Math.trunc(variantIndex) % EMAIL_VARIANT_COUNT) + EMAIL_VARIANT_COUNT) %
        EMAIL_VARIANT_COUNT
      : getDefaultEmailVariantIndex(code);

  if (idx === 1) {
    return {
      to,
      subject: stripDashes(`Attack Basketball pass for ${firstName}`),
      body: [
        `Hi ${firstName},`,
        '',
        'I saved a check in pass for you so getting into the gym is quick.',
        '',
        `Your number is ${code}. I attached your QR code here too, so just keep it on your phone and scan it at the desk or type your number in.`,
        '',
        'Thanks,',
        'Attack Basketball',
      ].join('\n'),
      variantIndex: idx,
      variantCount: EMAIL_VARIANT_COUNT,
    };
  }

  if (idx === 2) {
    return {
      to,
      subject: stripDashes(`${firstName} check in info for Attack Basketball`),
      body: [
        `Hey ${firstName},`,
        '',
        'Just sending over your check in info for Attack Basketball.',
        '',
        `Member number: ${code}`,
        '',
        `Save the QR picture I attached to your phone so you can scan right in, or just type ${code} on the keypad when you walk in. Let me know if you need anything.`,
      ].join('\n'),
      variantIndex: idx,
      variantCount: EMAIL_VARIANT_COUNT,
    };
  }

  return {
    to,
    subject: stripDashes('Your Attack Basketball check in code'),
    body: [
      `Hey ${firstName},`,
      '',
      'Here is your Attack Basketball check in pass for the gym.',
      '',
      `Your member number is ${code}. You can type that number in on your phone or scan the attached QR code at the front desk when you get here.`,
      '',
      'See you at the court!',
    ].join('\n'),
    variantIndex: idx,
    variantCount: EMAIL_VARIANT_COUNT,
  };
}

export function buildMailtoHref(params: {
  to: string;
  subject: string;
  body: string;
}): string {
  const cleanTo = sanitizeEmail(params.to);
  const query = new URLSearchParams();
  if (params.subject.trim()) query.set('subject', params.subject.trim());
  if (params.body.trim()) query.set('body', params.body.trim());
  const qs = query.toString().replace(/\+/g, '%20');
  return `mailto:${encodeURIComponent(cleanTo)}${qs ? `?${qs}` : ''}`;
}

function wrapBase64(b64: string, width = 76): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += width) {
    lines.push(b64.slice(i, i + width));
  }
  return lines.join('\r\n');
}

function safeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

export function buildMemberEmailEml(params: {
  to: string;
  subject: string;
  body: string;
  attachmentFilename: string;
  pngDataUrl: string;
}): string {
  const cleanTo = sanitizeEmail(params.to);
  const cleanSubject = safeHeaderValue(params.subject);
  const cleanFilename = params.attachmentFilename.replace(/[^a-zA-Z0-9._-]/g, '-');
  const commaIdx = params.pngDataUrl.indexOf(',');
  const base64Png = commaIdx >= 0 ? params.pngDataUrl.slice(commaIdx + 1) : params.pngDataUrl;
  const boundary = `atk_pass_${Date.now().toString(36)}`;

  const headers = [
    'MIME-Version: 1.0',
    'X-Unsent: 1',
    ...(cleanTo ? [`To: ${cleanTo}`] : []),
    `Subject: ${cleanSubject}`,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ];

  const textPart = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    params.body.replace(/\r?\n/g, '\r\n'),
  ];

  const attachmentPart = [
    `--${boundary}`,
    `Content-Type: image/png; name="${cleanFilename}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${cleanFilename}"`,
    '',
    wrapBase64(base64Png),
    `--${boundary}--`,
    '',
  ];

  return [...headers, '', ...textPart, '', ...attachmentPart].join('\r\n');
}

export function downloadEmlFile(emlContent: string, filename: string): void {
  const blob = new Blob([emlContent], { type: 'message/rfc822;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename.endsWith('.eml') ? filename : `${filename}.eml`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
