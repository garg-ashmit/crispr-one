/** The roll number is read from the college e-mail, never typed: programme letters, two digits for the year, branch letters, the number (bt25cse063). */
export interface Roll { rollNo: string; program: string; year: number; branch: string; number: number }

const ROLL = /^([a-z]{2,})(\d{2})([a-z]+)(\d+)$/;

/** null = a name-style address (anything that does not look like a roll number). */
export function parseRoll(email: string): Roll | null {
  const local = email.trim().toLowerCase().split('@')[0] ?? '';
  const m = ROLL.exec(local);
  if (!m) return null;
  return { rollNo: local, program: m[1]!, year: 2000 + Number(m[2]), branch: m[3]!, number: Number(m[4]) };
}

/** "Year 2" style label for the admission year: 1 in the admission year's first academic year (from July). */
export function studyYear(admissionYear: number, now = new Date()): number {
  const academic = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  return Math.max(1, academic - admissionYear + 1);
}

/** The fixed set of mood emojis. A mood is one of these and/or up to 40 characters, and stays until the person changes or removes it. */
export const MOODS = ['😀', '😴', '📚', '🎯', '💻', '🎮', '🎧', '🍕', '🏃', '🤒', '🎉', '🧘'] as const;
export function cleanMood(emoji: unknown, text: unknown): { emoji: string | null; text: string | null } | null {
  const e = typeof emoji === 'string' && emoji ? emoji : null;
  // eslint-disable-next-line no-control-regex
  const t = String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if ((e && !(MOODS as readonly string[]).includes(e)) || t.length > 40) return null;
  return { emoji: e, text: t || null };
}
