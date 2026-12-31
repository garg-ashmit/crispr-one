// What a notice says. Plain text only (the page escapes it). Text that comes from an event (reason, course, backend name) is cut in length and never trusted:
// no markup is built from it and no link ever comes from an event: links come only from the receiver's own settings.

export interface Links {
  /** The member's token page. */
  tokens: string;
  /** The content portal (uploads). Empty = no link. */
  content: string;
  /** The rental service. Empty = no link. */
  rental: string;
  /** The home page of Crispr One (welcome). */
  home: string;
}

export interface NewNotice {
  userId: string;
  kind: string;
  title: string;
  body: string;
  link: string | null;
  /** The notification switch (user_preferences key) that turns this kind off; null = no switch. */
  switch: 'token_changes' | 'upload_reviews' | null;
}

type Data = Record<string, unknown>;

/** Who may publish which event: everything else is refused as a forged sender. */
export const PRODUCERS: Record<string, string> = {
  'upload.approved': 'content-portal',
  'upload.rejected': 'content-portal',
  'token.earned': 'crisper-one',
  'token.spent': 'crisper-one',
  'user.registered': 'crisper-one',
  'user.renamed': 'crisper-one',
  'rental.lifecycle_changed': 'rental-service',
};
export const EVENT_TYPES = Object.keys(PRODUCERS);

/** Text from an event: control characters and runs of blanks removed, then cut. */
export const clean = (v: unknown, max: number): string => {
  const s = (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0);
const tokens = (k: number): string => `${k} token${k === 1 ? '' : 's'}`;
const words = (reason: string, max = 60): string => clean(reason, max).replace(/_/g, ' ');
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const day = (iso: unknown): string => {
  const d = new Date(typeof iso === 'string' ? iso : NaN);
  return Number.isNaN(d.getTime()) ? '' : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
const orNull = (u: string): string | null => u || null;

const KEPT = (delete_after: unknown): string => {
  const d = day(delete_after);
  return d ? ` Your data is kept until ${d}.` : '';
};

/** The rental texts are chosen by REASON, not only by state (rental-service chat, R8). Returns null when the member needs no notice. */
function rental(userId: string, d: Data, links: Links): NewNotice | null {
  const state = clean(d.state, 20);
  const reason = clean(d.reason, 80);
  const what = words(clean(d.backend, 40)) || 'rental';
  const base = { userId, link: orNull(links.rental), switch: null } as const;
  const make = (kind: string, title: string, body: string): NewNotice => ({ ...base, kind, title, body });
  // Reasons that tell the member something specific, whatever the state says (Rentals 0.5.0).
  const NEWS: Record<string, [string, string, string]> = {
    hours_60_left: ['rental_hours_low', 'Your Linux instance has 60 minutes left this week', 'Your free hours for this week are nearly used up.'],
    hours_10_left: ['rental_hours_low', 'Your Linux instance has 10 minutes left this week', 'Your free hours for this week are almost gone.'],
    queue_turn: ['rental_queue_turn', 'It is your turn', 'It is your turn. Start your service within 15 minutes.'],
    copy_ready: ['rental_copy_ready', 'Your download is ready', `Your ${what} download is ready. Open Rentals to get it.`],
    update_failed: ['rental_update_failed', `The automatic update of your ${what} failed`, 'Your website was not changed. Open Rentals to see what happened.'],
  };
  const news = NEWS[reason];
  if (news) return make(news[0], news[1], news[2]);
  switch (state) {
    case 'expiring':
      if (reason === 'data_deleted_soon') {
        const d2 = day(d.delete_after);
        return make('rental_expiring', `Your ${what} data will be deleted`, d2 ? `Your data is deleted on ${d2}.` : 'Your data will be deleted soon.');
      }
      // A reason we do not know gets a neutral text: never "stops soon, extend it" for news that is not about time or tokens.
      if (reason && !['time_running_out', 'balance_low', 'no_tokens'].includes(reason)) return make('rental_news', `News about your ${what}`, 'Open Rentals to see what changed.');
      return make('rental_expiring', `Your ${what} rental stops soon`, 'Time or tokens are running out. Extend it or add tokens to keep it running.');
    case 'stopped': {
      if (reason === 'stopped_by_member' || reason === 'account_closed') return null;
      const why: Record<string, string> = {
        time_used_up: 'The rented time is used up.',
        no_tokens: 'Your tokens ran out.',
        platform_stopped: 'The platform stopped it.',
      };
      const text = why[reason] ?? (reason.startsWith('admin:') ? `An administrator stopped it: ${clean(reason.slice(6), 200)}` : 'It was stopped.');
      return make('rental_stopped', `Your ${what} rental stopped`, `${text}${KEPT(d.delete_after)}`);
    }
    case 'failed':
      return make('rental_failed', `Your ${what} rental failed`, `Something went wrong and it could not be started or kept running. Nothing was lost to you beyond what the rental page shows.${KEPT(d.delete_after)}`);
    case 'deleted':
      if (reason === 'account_closed') return null;
      return make('rental_deleted', `Your ${what} data was deleted`, reason === 'delete_requested' ? 'As you asked, your data was deleted.' : 'The time to keep your data is over, so it was deleted.');
    default:
      return null; // requested, provisioning, active: nothing to tell
  }
}

/** Texts for tokens that moved between people or were changed by the team. The other person's name comes in `reference` as "from Name" or "to Name". */
function tokenSpecial(reason: string, reference: string, amount: number, balance: number): { title: string; body: string } | null {
  const who = reference.replace(/^(from|to) /, '') || 'someone';
  if (reason === 'transfer_received') return { title: `${who} sent you ${tokens(amount)}`, body: `${who} sent you ${tokens(amount)}. New balance: ${balance}.` };
  if (reason === 'transfer_sent') return { title: `You sent ${tokens(amount)} to ${who}`, body: `You sent ${tokens(amount)} to ${who}. New balance: ${balance}.` };
  if (reason === 'staff_give') return { title: `The team gave you ${tokens(amount)}`, body: `The team gave you ${tokens(amount)}. New balance: ${balance}.` };
  if (reason === 'staff_take') return { title: `The team took ${tokens(amount)}`, body: `The team took ${tokens(amount)} from your balance. New balance: ${balance}.` };
  return null;
}

export function noticeFor(type: string, data: Data, links: Links): NewNotice | null {
  switch (type) {
    case 'upload.approved': {
      const course = clean(data.course, 80);
      return {
        userId: String(data.user_id), kind: 'upload_approved', switch: 'upload_reviews',
        title: 'Your upload was approved',
        body: `Your upload${course ? ` for ${course}` : ''} passed moderation and is now published. Thank you for sharing it.`,
        link: orNull(links.content),
      };
    }
    case 'upload.rejected':
      return {
        userId: String(data.user_id), kind: 'upload_rejected', switch: 'upload_reviews',
        title: 'Your upload was not approved',
        body: `A moderator did not approve your upload. Reason: ${clean(data.reason, 300) || 'not given'}.`,
        link: orNull(links.content),
      };
    case 'token.earned': {
      const amount = num(data.amount);
      const special = tokenSpecial(String(data.reason ?? ''), clean(data.reference, 120), amount, num(data.balance_after));
      if (special) return { userId: String(data.user_id), kind: 'token_earned', switch: 'token_changes', ...special, link: orNull(links.tokens) };
      return {
        userId: String(data.user_id), kind: 'token_earned', switch: 'token_changes',
        title: `You earned ${tokens(amount)}`,
        body: `${tokens(amount)} for ${words(String(data.reason ?? ''))}. New balance: ${num(data.balance_after)}.`,
        link: orNull(links.tokens),
      };
    }
    case 'token.spent': {
      const amount = num(data.amount);
      const special = tokenSpecial(String(data.reason ?? ''), clean(data.reference, 120), amount, num(data.balance_after));
      if (special) return { userId: String(data.user_id), kind: 'token_spent', switch: 'token_changes', ...special, link: orNull(links.tokens) };
      return {
        userId: String(data.user_id), kind: 'token_spent', switch: 'token_changes',
        title: `You spent ${tokens(amount)}`,
        body: `${tokens(amount)} for ${words(String(data.reason ?? ''))}. New balance: ${num(data.balance_after)}.`,
        link: orNull(links.tokens),
      };
    }
    case 'user.registered':
      return {
        userId: String(data.user_id), kind: 'welcome', switch: null,
        title: 'Welcome to Crispr One',
        body: 'Your account is ready. One sign-in works for every CRISPR service. Notices about your activity will appear here.',
        link: orNull(links.home),
      };
    case 'rental.lifecycle_changed':
      return rental(String(data.owner_sub), data, links);
    default:
      return null;
  }
}
