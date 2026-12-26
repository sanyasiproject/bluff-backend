import type { Document, Filter, WithId } from 'mongodb';
import type { UserDoc } from '../db/documents.js';

/** what a game's end reads of each account, once: everything its pieces decide from and what the result page shows (never habits: they are big) */
export const ACCOUNT_FIELDS = {
  displayName: 1,
  coins: 1,
  stats: 1,
  gamesToday: 1,
  gamesTodayDay: 1,
  winStreak: 1,
  shop: 1,
  missions: 1,
  ranked: 1,
  held: 1,
  gameFees: 1,
  invite: 1,
  rescueDay: 1,
  rescues: 1,
  blocked: 1,
  deletedAt: 1,
} as const satisfies Partial<Record<keyof UserDoc, 1>>;

/** an account as a game's end read it */
export type LoadedAccount = WithId<Pick<UserDoc, keyof typeof ACCOUNT_FIELDS>>;

/**
 * everything one game changes on one account, gathered so it goes out as ONE update (a pipeline) instead of one write per piece.
 * A piece that decided from a value it read adds that value as a guard: when it no longer holds, nothing is written and
 * the caller reads the account again and works every piece out again. Nothing is written here
 */
export class AccountChange {
  private readonly guards: Filter<UserDoc>[] = [];
  private readonly sums = new Map<string, { n: number; more: Document[] }>();
  private readonly fields: Record<string, unknown> = {};
  private readonly gone: string[] = [];
  private readonly later: Document[] = [];
  private readonly after: ((saved: LoadedAccount) => void)[] = [];

  constructor(
    /** the account as it was read: every piece decides from this */
    readonly user: LoadedAccount,
    /** the pieces guarded on a counter (missions, rank) kept losing to other writes: this try goes without them */
    readonly lean = false,
  ) {}

  /** the write only happens while this still holds */
  need(guard: Filter<UserDoc>): void {
    this.guards.push(guard);
  }

  /** adds to a number, like $inc (0 still makes the field) */
  inc(path: string, n: number): void {
    // $inc refuses what isn't a number; a sum in a pipeline would quietly save null
    if (typeof n !== 'number') throw new TypeError(`${path} can't grow by ${String(n)}`);
    this.sum(path).n += n;
  }

  /** adds an amount the database works out in the same write */
  add(path: string, amount: Document): void {
    this.sum(path).more.push(amount);
  }

  /** keeps the higher number, like $max */
  max(path: string, n: number): void {
    this.fields[path] = { $max: [`$${path}`, n] };
  }

  /** a plain value, like $set */
  set(path: string, value: unknown): void {
    this.fields[path] = { $literal: value };
  }

  /** a value the database works out from the account as it is at the write */
  expr(path: string, value: Document): void {
    this.fields[path] = value;
  }

  /** one more item at the end of a list, like $push */
  push(path: string, item: unknown): void {
    this.fields[path] = { $concatArrays: [{ $ifNull: [`$${path}`, []] }, [{ $literal: item }]] };
  }

  /** takes a field away, like $unset */
  unset(path: string): void {
    this.gone.push(path);
  }

  /** whole stages that run after everything else */
  stages(list: Document[]): void {
    this.later.push(...list);
  }

  /** runs once the write went through, with the account as saved; never when it didn't */
  onSaved(fn: (saved: LoadedAccount) => void): void {
    this.after.push(fn);
  }

  /** nothing to write */
  get empty(): boolean {
    return this.sums.size === 0 && Object.keys(this.fields).length === 0 && this.gone.length === 0 && this.later.length === 0;
  }

  /** the account, while every guard still holds */
  filter(): Filter<UserDoc> {
    return this.guards.length > 0 ? { _id: this.user._id, $and: this.guards } : { _id: this.user._id };
  }

  /** the one update: every sum and value in one stage (each reads the account as it was), then the fields taken away, then the later stages */
  pipeline(): Document[] {
    const set: Document = { ...this.fields };
    for (const [path, { n, more }] of this.sums) set[path] = { $add: [{ $ifNull: [`$${path}`, 0] }, n, ...more] };
    const out: Document[] = [];
    if (Object.keys(set).length > 0) out.push({ $set: set });
    if (this.gone.length > 0) out.push({ $unset: this.gone });
    return [...out, ...this.later];
  }

  /** the write went through */
  saved(user: LoadedAccount): void {
    for (const fn of this.after) fn(user);
  }

  private sum(path: string): { n: number; more: Document[] } {
    let s = this.sums.get(path);
    if (!s) {
      s = { n: 0, more: [] };
      this.sums.set(path, s);
    }
    return s;
  }
}
