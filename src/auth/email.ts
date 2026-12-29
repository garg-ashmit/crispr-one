const EMAIL = /^([^@\s]+)@([^@\s]+)$/;

/** Lower-cases and trims. Returns undefined unless it is exactly one local part, one @ and one domain, with no control characters. */
export function normalizeEmail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const email = raw.trim().toLowerCase();
  // eslint-disable-next-line no-control-regex
  if (email.length > 254 || /[\u0000-\u001f\u007f]/.test(email)) return undefined;
  return EMAIL.test(email) ? email : undefined;
}
