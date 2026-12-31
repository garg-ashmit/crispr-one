import { describe, expect, it } from 'vitest';
import { clean, EVENT_TYPES, noticeFor, PRODUCERS, type Links } from '../src/inbox/texts.js';

const LINKS: Links = { tokens: 'https://one.example/tokens', content: 'https://content.example', rental: 'https://rent.example', home: 'https://one.example' };
const U = '11111111-1111-4111-8111-111111111111';
const rent = (state: string, reason?: string, extra: Record<string, unknown> = {}) =>
  noticeFor('rental.lifecycle_changed', { rental_id: U, owner_sub: U, backend: 'hosting', state, ...(reason ? { reason } : {}), ...extra }, LINKS);

describe('notice texts', () => {
  it('every consumed event type has exactly one allowed producer', () => {
    expect(PRODUCERS).toEqual({
      'upload.approved': 'content-portal', 'upload.rejected': 'content-portal', 'token.earned': 'crisper-one', 'token.spent': 'crisper-one',
      'user.registered': 'crisper-one', 'rental.lifecycle_changed': 'rental-service',
    });
    expect(EVENT_TYPES).toHaveLength(6);
  });

  it('upload, token and welcome notices say the right thing and link only to configured addresses', () => {
    expect(noticeFor('upload.approved', { user_id: U, course: 'CS101' }, LINKS)).toMatchObject({ kind: 'upload_approved', switch: 'upload_reviews', link: 'https://content.example', userId: U });
    expect(noticeFor('upload.rejected', { user_id: U, reason: 'blurry scan' }, LINKS)!.body).toContain('blurry scan');
    expect(noticeFor('token.earned', { user_id: U, amount: 3, reason: 'upload_approved', balance_after: 10 }, LINKS)).toMatchObject({ title: 'You earned 3 tokens', switch: 'token_changes', link: 'https://one.example/tokens' });
    expect(noticeFor('token.spent', { user_id: U, amount: 1, reason: 'hosting_rental', balance_after: 9 }, LINKS)).toMatchObject({ title: 'You spent 1 token', kind: 'token_spent' });
    expect(noticeFor('user.registered', { user_id: U, roles: [] }, LINKS)).toMatchObject({ kind: 'welcome', switch: null, title: 'Welcome to Crispr One', link: 'https://one.example' });
    expect(noticeFor('user.deleted', { user_id: U }, LINKS)).toBeNull();
  });

  it('no link is ever taken from an event, and no link is shown when none is configured', () => {
    const n = noticeFor('upload.approved', { user_id: U, course: 'x', link: 'https://evil.example', url: 'https://evil.example' }, { ...LINKS, content: '' })!;
    expect(n.link).toBeNull();
    expect(JSON.stringify(n)).not.toContain('evil');
  });

  it('text that comes from an event is cut in length, stripped of control characters and never becomes markup', () => {
    const big = 'a'.repeat(5000);
    expect(clean(big, 300)).toHaveLength(300);
    expect(clean('line1\r\nline2\u0000‮  spaced', 100)).not.toMatch(/[\u0000-\u001f]/);
    const n = noticeFor('upload.rejected', { user_id: U, reason: `<script>alert(1)</script>${big}` }, LINKS)!;
    expect(n.body.length).toBeLessThan(400);
    expect(n.title.length).toBeLessThan(200);
  });

  describe('rental notices are chosen by reason (N1)', () => {
    it.each(['time_running_out', 'balance_low', 'no_tokens'])('expiring: %s says it stops soon', (r) => {
      expect(rent('expiring', r)).toMatchObject({ kind: 'rental_expiring', link: 'https://rent.example', switch: null });
      expect(rent('expiring', r)!.title).toContain('stops soon');
    });
    it.each([['hours_60_left', '60 minutes'], ['hours_10_left', '10 minutes'], ['queue_turn', 'your turn'], ['copy_ready', 'download is ready'], ['update_failed', 'update']])('news: %s', (r, word) => {
      expect(rent('active', r)!.title.toLowerCase()).toContain(word);
      expect(rent('active', r)!.link).toBe('https://rent.example');
    });
    it('queue_turn says 15 minutes; an unknown reason is neutral and never "stops soon"', () => {
      expect(rent('active', 'queue_turn')!.body).toContain('15 minutes');
      const n = rent('expiring', 'something_new')!;
      expect(n.title + n.body).not.toMatch(/stops soon|Extend/);
    });
    it('expiring: data_deleted_soon names the day', () => {
      expect(rent('expiring', 'data_deleted_soon', { delete_after: '2027-02-03T10:00:00Z' })!.body).toBe('Your data is deleted on 3 February 2027.');
    });
    it.each(['time_used_up', 'no_tokens', 'platform_stopped', 'admin: moved the machine'])('stopped: %s is a notice, with "your data is kept until" when a date is given', (r) => {
      const n = rent('stopped', r, { delete_after: '2027-01-20T00:00:00Z' })!;
      expect(n.kind).toBe('rental_stopped');
      expect(n.body).toContain('Your data is kept until 20 January 2027.');
    });
    it('stopped: no date, no "kept until"; an admin reason is cut', () => {
      expect(rent('stopped', 'time_used_up')!.body).not.toContain('kept until');
      expect(rent('stopped', `admin: ${'z'.repeat(900)}`)!.body.length).toBeLessThan(400);
    });
    it.each(['stopped_by_member', 'account_closed'])('stopped: %s gives no notice', (r) => expect(rent('stopped', r)).toBeNull());
    it.each(['kept_long_enough', 'delete_requested'])('deleted: %s is a notice', (r) => expect(rent('deleted', r)!.kind).toBe('rental_deleted'));
    it('deleted: account_closed gives no notice', () => expect(rent('deleted', 'account_closed')).toBeNull());
    it('failed is a notice; requested, provisioning and active are not', () => {
      expect(rent('failed', 'x')!.kind).toBe('rental_failed');
      for (const st of ['requested', 'provisioning', 'active']) expect(rent(st)).toBeNull();
    });
    it('an unknown reason still tells the member (never silence a stop), and the operator is the rental owner', () => {
      expect(rent('stopped', 'something_new')!.body).toContain('It was stopped.');
      expect(rent('stopped', 'time_used_up')!.userId).toBe(U);
    });
  });
});
