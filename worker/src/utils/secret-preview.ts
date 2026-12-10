/** Fixed previews reveal neither credential characters nor their length. */
const SECRET_PREVIEW = '********';

export function maskSecretPreview(value: string | null | undefined): string {
  return typeof value === 'string' && value.trim() !== '' ? SECRET_PREVIEW : '';
}

/** Only the complete preview is reserved; embedded asterisks are real input. */
export function isMaskedSecretPreview(value: unknown): boolean {
  return value === SECRET_PREVIEW;
}
