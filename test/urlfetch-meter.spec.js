import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Code from '../src/Code.js';

// UrlFetch consumption metering: daily counts in script properties
// under urlfetch_count_YYYY-MM-DD (Pacific Time), read back through
// action=urlfetch_stats.

let store;
let setPropertyCalls;

const installProperties = (seed = {}) => {
  store = { ...seed };
  setPropertyCalls = [];
  global.PropertiesService = {
    getScriptProperties: vi.fn(() => ({
      getProperty: vi.fn((key) => (key in store ? store[key] : null)),
      setProperty: vi.fn((key, value) => {
        setPropertyCalls.push(key);
        store[key] = String(value);
      }),
      deleteProperty: vi.fn((key) => { delete store[key]; }),
      getProperties: vi.fn(() => ({ ...store })),
    })),
  };
};

const todayKey = () => `urlfetch_count_${Code.urlFetchPacificDate_(Date.now())}`;

const shiftDate = (dateStr, days) =>
  new Date(Date.parse(`${dateStr}T00:00:00Z`) + days * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);

beforeEach(() => {
  delete global.LockService;
  // Buffered counts live in module memory across tests in this file:
  // flush any leftover into a throwaway store, then start clean.
  installProperties();
  Code.flushUrlFetchCount_();
  installProperties();
  global.UrlFetchApp = {
    fetch: vi.fn(() => ({ getResponseCode: () => 200, getContentText: () => '{}' })),
    fetchAll: vi.fn((requests) => requests.map(() => ({ getResponseCode: () => 200 }))),
  };
  global.ContentService = {
    MimeType: { JSON: 'JSON', JAVASCRIPT: 'JAVASCRIPT' },
    createTextOutput: vi.fn((text) => {
      const out = {
        text: text || '',
        setMimeType() { return out; },
        setContent(content) { out.text = content; return out; },
      };
      return out;
    }),
  };
});

describe('urlFetchPacificDate_', () => {
  it('uses the Pacific-Time calendar date (winter, PST = UTC-8)', () => {
    expect(Code.urlFetchPacificDate_(Date.parse('2026-12-22T07:30:00Z'))).toBe('2026-12-21');
    expect(Code.urlFetchPacificDate_(Date.parse('2026-12-22T08:30:00Z'))).toBe('2026-12-22');
  });

  it('uses the Pacific-Time calendar date (summer, PDT = UTC-7)', () => {
    expect(Code.urlFetchPacificDate_(Date.parse('2026-07-01T06:30:00Z'))).toBe('2026-06-30');
    expect(Code.urlFetchPacificDate_(Date.parse('2026-07-01T07:30:00Z'))).toBe('2026-07-01');
  });
});

describe('fetchMetered_', () => {
  it('counts one per fetch, accumulates, and passes arguments through', () => {
    const first = Code.fetchMetered_('https://example.com/a', { muteHttpExceptions: true });
    Code.fetchMetered_('https://example.com/b', { muteHttpExceptions: true });
    expect(first.getResponseCode()).toBe(200);
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(2);
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledWith(
      'https://example.com/a', { muteHttpExceptions: true });
    // Buffered in memory: no property write until a flush.
    expect(store[todayKey()]).toBeUndefined();
    expect(setPropertyCalls).toEqual([]);
    Code.flushUrlFetchCount_();
    expect(store[todayKey()]).toBe('2');
    expect(setPropertyCalls).toEqual([todayKey()]);
  });

  it('adds to an existing count and tolerates a non-numeric stored value', () => {
    installProperties({ [todayKey()]: '41' });
    Code.fetchMetered_('https://example.com/');
    Code.flushUrlFetchCount_();
    expect(store[todayKey()]).toBe('42');
    installProperties({ [todayKey()]: 'not-a-number' });
    Code.fetchMetered_('https://example.com/');
    Code.flushUrlFetchCount_();
    expect(store[todayKey()]).toBe('1');
  });

  it('prunes count keys older than the most recent 14 days only', () => {
    // Pruning runs once per Pacific day per execution; earlier tests
    // in this file already flushed (and pruned) for the real today,
    // so run this one as tomorrow's execution.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 24 * 60 * 60 * 1000));
    const today = Code.urlFetchPacificDate_(Date.now());
    installProperties({
      [`urlfetch_count_${shiftDate(today, -13)}`]: '3',
      [`urlfetch_count_${shiftDate(today, -14)}`]: '4',
      'urlfetch_count_2020-01-01': '5',
      OTHER_PROPERTY: 'keep-me',
    });
    Code.fetchMetered_('https://example.com/');
    Code.flushUrlFetchCount_();
    expect(store[`urlfetch_count_${shiftDate(today, -13)}`]).toBe('3');
    expect(store[`urlfetch_count_${shiftDate(today, -14)}`]).toBeUndefined();
    expect(store['urlfetch_count_2020-01-01']).toBeUndefined();
    expect(store.OTHER_PROPERTY).toBe('keep-me');
    expect(store[todayKey()]).toBe('1');
    vi.useRealTimers();
  });

  it('never breaks the fetch when metering fails', () => {
    global.PropertiesService = {
      getScriptProperties: vi.fn(() => { throw new Error('properties down'); }),
    };
    expect(Code.fetchMetered_('https://example.com/').getResponseCode()).toBe(200);
    delete global.PropertiesService;
    expect(Code.fetchMetered_('https://example.com/').getResponseCode()).toBe(200);
    expect(() => Code.flushUrlFetchCount_()).not.toThrow();
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(2);
  });
});

describe('fetchAllMetered_', () => {
  it('counts one per request in the batch', () => {
    const requests = [{ url: 'https://example.com/1' }, { url: 'https://example.com/2' },
      { url: 'https://example.com/3' }];
    const responses = Code.fetchAllMetered_(requests);
    expect(responses).toHaveLength(3);
    expect(global.UrlFetchApp.fetchAll).toHaveBeenCalledWith(requests);
    expect(store[todayKey()]).toBeUndefined();
    Code.flushUrlFetchCount_();
    expect(store[todayKey()]).toBe('3');
  });

  it('counts nothing for an empty batch', () => {
    Code.fetchAllMetered_([]);
    Code.flushUrlFetchCount_();
    expect(store[todayKey()]).toBeUndefined();
  });
});

describe('buffered flushing', () => {
  it('flushes automatically once 50 counts are pending', () => {
    for (let i = 0; i < 49; i += 1) Code.fetchMetered_('https://example.com/');
    expect(store[todayKey()]).toBeUndefined();
    expect(setPropertyCalls).toEqual([]);
    Code.fetchMetered_('https://example.com/');
    expect(store[todayKey()]).toBe('50');
    expect(setPropertyCalls).toEqual([todayKey()]);
  });

  it('flushes 10+ seconds after the first pending count only once 20 are pending', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-22T12:00:00Z'));
      const key = 'urlfetch_count_2026-12-22';
      Code.fetchMetered_('https://example.com/');
      vi.advanceTimersByTime(9999);
      Code.fetchMetered_('https://example.com/');
      expect(store[key]).toBeUndefined();
      vi.advanceTimersByTime(1);
      // 10+ seconds elapsed but only 2 pending (< 20): no flush.
      Code.fetchMetered_('https://example.com/');
      expect(store[key]).toBeUndefined();
      expect(setPropertyCalls).toEqual([]);
      for (let i = 0; i < 17; i += 1) Code.fetchMetered_('https://example.com/');
      expect(store[key]).toBeUndefined();
      // Now 20 are pending and 10+ seconds have elapsed: the next
      // fetch flushes the 20; the newest count stays buffered.
      Code.fetchMetered_('https://example.com/');
      expect(store[key]).toBe('20');
      Code.flushUrlFetchCount_();
      expect(store[key]).toBe('21');
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards fewer than 20 pending at entry exit, flushes at 20', () => {
    for (let i = 0; i < 19; i += 1) Code.fetchMetered_('https://example.com/');
    Code.flushUrlFetchCountAtExit_();
    // No property read/write for a small execution, and the counts
    // are discarded rather than kept for a later flush.
    expect(store[todayKey()]).toBeUndefined();
    expect(setPropertyCalls).toEqual([]);
    Code.flushUrlFetchCount_();
    expect(store[todayKey()]).toBeUndefined();
    for (let i = 0; i < 20; i += 1) Code.fetchMetered_('https://example.com/');
    Code.flushUrlFetchCountAtExit_();
    expect(store[todayKey()]).toBe('20');
    expect(setPropertyCalls).toEqual([todayKey()]);
  });

  it('flushes under the script lock and discards counts when it cannot be obtained', () => {
    const releaseLock = vi.fn();
    const tryLock = vi.fn(() => false);
    global.LockService = { getScriptLock: vi.fn(() => ({ tryLock, releaseLock })) };
    try {
      Code.fetchMetered_('https://example.com/');
      expect(Code.flushUrlFetchCount_()).toBe(false);
      expect(tryLock).toHaveBeenCalledWith(1000);
      expect(releaseLock).not.toHaveBeenCalled();
      expect(store[todayKey()]).toBeUndefined();
      // Discarded, not kept: a later unlocked flush writes nothing.
      delete global.LockService;
      Code.flushUrlFetchCount_();
      expect(store[todayKey()]).toBeUndefined();

      // Lock obtained: get+set happen and the lock is released.
      tryLock.mockReturnValue(true);
      global.LockService = { getScriptLock: vi.fn(() => ({ tryLock, releaseLock })) };
      Code.fetchMetered_('https://example.com/');
      expect(Code.flushUrlFetchCount_()).toBe(true);
      expect(store[todayKey()]).toBe('1');
      expect(releaseLock).toHaveBeenCalledTimes(1);

      // Already held by this execution: flush inside it without
      // re-acquiring or releasing the outer lock.
      const outerTryLock = vi.fn(() => true);
      const outerReleaseLock = vi.fn();
      global.LockService = {
        getScriptLock: vi.fn(() => ({
          tryLock: outerTryLock, releaseLock: outerReleaseLock, hasLock: () => true,
        })),
      };
      Code.fetchMetered_('https://example.com/');
      expect(Code.flushUrlFetchCount_()).toBe(true);
      expect(store[todayKey()]).toBe('2');
      expect(outerTryLock).not.toHaveBeenCalled();
      expect(outerReleaseLock).not.toHaveBeenCalled();
    } finally {
      delete global.LockService;
    }
  });

  it('flushes without LockService when it is unavailable', () => {
    delete global.LockService;
    Code.fetchMetered_('https://example.com/');
    expect(Code.flushUrlFetchCount_()).toBe(true);
    expect(store[todayKey()]).toBe('1');
  });

  it('flushes pending counts before stats are read', () => {
    installProperties({ [todayKey()]: '5' });
    Code.fetchMetered_('https://example.com/');
    Code.fetchMetered_('https://example.com/');
    const today = Code.urlFetchPacificDate_(Date.now());
    expect(Code.urlFetchStats_()).toEqual({ [today]: 7 });
    expect(store[todayKey()]).toBe('7');
  });
});

describe('urlFetchStats_', () => {
  it('returns only the daily count keys, as numbers', () => {
    installProperties({
      'urlfetch_count_2026-12-20': '7',
      'urlfetch_count_2026-12-21': 'oops',
      OTHER_PROPERTY: '9',
      'urlfetch_count_not-a-date': '3',
    });
    expect(Code.urlFetchStats_()).toEqual({ '2026-12-20': 7, '2026-12-21': 0 });
  });

  it('returns an empty object when properties are unavailable', () => {
    delete global.PropertiesService;
    expect(Code.urlFetchStats_()).toEqual({});
  });
});

describe('action=urlfetch_stats', () => {
  it('answers on doGet with the stats token, without fetching anything', () => {
    installProperties({
      'urlfetch_count_2026-12-21': '12',
      URLFETCH_STATS_TOKEN: 'stats-token-fixture',
    });
    const out = Code.doGet({
      parameter: { action: 'urlfetch_stats', token: 'stats-token-fixture' },
    });
    expect(JSON.parse(out.text)).toEqual({ ok: true, counts: { '2026-12-21': 12 } });
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    expect(global.UrlFetchApp.fetchAll).not.toHaveBeenCalled();
  });

  it('answers on doPost with the stats token, without fetching anything', () => {
    installProperties({
      'urlfetch_count_2026-12-21': '12',
      URLFETCH_STATS_TOKEN: 'stats-token-fixture',
    });
    const out = Code.doPost({
      postData: {
        contents: JSON.stringify({ action: 'urlfetch_stats', token: 'stats-token-fixture' }),
      },
    });
    expect(JSON.parse(out.text)).toEqual({ ok: true, counts: { '2026-12-21': 12 } });
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });
  it('rejects unauthenticated callers and fails closed without a token property', () => {
    installProperties({
      'urlfetch_count_2026-12-21': '12',
      URLFETCH_STATS_TOKEN: 'stats-token-fixture',
    });
    const noToken = Code.doGet({ parameter: { action: 'urlfetch_stats' } });
    expect(JSON.parse(noToken.text)).toMatchObject({ ok: false, status: 401 });
    const wrong = Code.doPost({
      postData: {
        contents: JSON.stringify({ action: 'urlfetch_stats', token: 'wrong' }),
      },
    });
    expect(JSON.parse(wrong.text)).toMatchObject({ ok: false, status: 401 });
    installProperties({ 'urlfetch_count_2026-12-21': '12' });
    const unset = Code.doGet({
      parameter: { action: 'urlfetch_stats', token: 'stats-token-fixture' },
    });
    expect(JSON.parse(unset.text)).toMatchObject({ ok: false, status: 401 });
  });
});
