import { describe, it, expect } from 'vitest';
import {
  parseVimeoUrl,
  vimeoProbeUrl,
  probeHeaders,
  videoKey,
  classifyProbe,
  confirmVerdict,
  isImplausible,
  isInformative,
  shouldAlert,
  newlyBroken,
  mapWithConcurrency,
} from './video-check';

describe('parseVimeoUrl', () => {
  it('parses the share form with an unlisted hash (onboarding modules)', () => {
    expect(parseVimeoUrl('https://vimeo.com/1154820032/888e2684cd')).toEqual({
      id: '1154820032',
      hash: '888e2684cd',
    });
  });

  it('parses the embed form with ?h= (QLIK and PMP courses)', () => {
    expect(parseVimeoUrl('https://player.vimeo.com/video/1152034698?h=b5f48681c8')).toEqual({
      id: '1152034698',
      hash: 'b5f48681c8',
    });
  });

  it('parses a public URL with no hash', () => {
    expect(parseVimeoUrl('https://vimeo.com/76979871')).toEqual({ id: '76979871', hash: null });
  });

  it('keeps extra player query params out of the hash', () => {
    expect(
      parseVimeoUrl('https://player.vimeo.com/video/123456789?h=abc123def4&autoplay=0&title=0')
    ).toEqual({ id: '123456789', hash: 'abc123def4' });
  });

  it('returns null for a non-Vimeo host — those lessons are skipped, never guessed', () => {
    expect(parseVimeoUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBeNull();
    expect(parseVimeoUrl('https://utfs.io/f/somefile.mp4')).toBeNull();
  });

  it('returns null for empty input', () => {
    expect(parseVimeoUrl(null)).toBeNull();
    expect(parseVimeoUrl(undefined)).toBeNull();
    expect(parseVimeoUrl('')).toBeNull();
  });
});

describe('vimeoProbeUrl', () => {
  it('carries the hash so unlisted videos can be probed at all', () => {
    expect(vimeoProbeUrl({ id: '1154820032', hash: '888e2684cd' })).toBe(
      'https://player.vimeo.com/video/1154820032?h=888e2684cd'
    );
  });

  it('omits the hash when there is none', () => {
    expect(vimeoProbeUrl({ id: '76979871', hash: null })).toBe(
      'https://player.vimeo.com/video/76979871'
    );
  });

  it('probes the player, never /config — that endpoint 403s when throttled', () => {
    expect(vimeoProbeUrl({ id: '123456789', hash: 'abc' })).not.toContain('/config');
  });
});

describe('probeHeaders', () => {
  /*
   * These pin the 2026-08-12 false alarm: 28 healthy onboarding videos were
   * written off as dead because the probe arrived with no `Referer` and Vimeo
   * refuses a domain-restricted embed exactly the way it refuses a deleted one.
   * The status codes asserted in the comments were measured against Vimeo, not
   * assumed.
   */
  it('sends the app origin as Referer — the only credential a hashless embed has', () => {
    expect(probeHeaders('https://lms.unilinkportal.com')).toEqual({
      Referer: 'https://lms.unilinkportal.com/',
      Origin: 'https://lms.unilinkportal.com',
    });
  });

  it('reduces a full URL to its origin, so a path never leaks into the Referer', () => {
    expect(probeHeaders('https://lms.unilinkportal.com/courses/onboarding-module-1')).toEqual({
      Referer: 'https://lms.unilinkportal.com/',
      Origin: 'https://lms.unilinkportal.com',
    });
  });

  it('always produces a Referer with a trailing slash — the measured-good form', () => {
    expect(probeHeaders('https://example.test').Referer).toBe('https://example.test/');
  });

  it('throws on a malformed origin instead of degrading to a header-less probe', () => {
    // Silently falling back to no Referer is the failure mode this whole
    // function exists to prevent, so it must fail loudly at the boundary.
    expect(() => probeHeaders('')).toThrow();
    expect(() => probeHeaders('lms.unilinkportal.com')).toThrow();
  });
});

describe('confirmVerdict', () => {
  const dead = { status: 'unavailable' as const, detail: 'Vimeo refused playback (403)' };
  const alive = { status: 'ok' as const, detail: 'playable (200)' };
  const noInfo = { status: 'unchecked' as const, detail: 'rate limited by Vimeo (429)' };

  it('confirms a video that fails twice', () => {
    expect(confirmVerdict(dead, dead).status).toBe('unavailable');
  });

  it('clears a video that passes the confirmation probe — the throttling case', () => {
    expect(confirmVerdict(dead, alive).status).toBe('ok');
  });

  it('refuses to write off a video whose confirmation was itself inconclusive', () => {
    expect(confirmVerdict(dead, noInfo).status).toBe('unchecked');
  });

  it('leaves a passing first probe alone', () => {
    expect(confirmVerdict(alive, dead)).toBe(alive);
    expect(confirmVerdict(noInfo, dead)).toBe(noInfo);
  });
});

describe('isImplausible', () => {
  it('flags the 120-of-218 shape that throttling actually produced', () => {
    expect(isImplausible(120, 218)).toBe(true);
  });

  it('does not flag the real break — 25 of 224', () => {
    expect(isImplausible(25, 224)).toBe(false);
  });

  it('does not flag a clean run', () => {
    expect(isImplausible(0, 224)).toBe(false);
  });

  it('never divides by zero', () => {
    expect(isImplausible(0, 0)).toBe(false);
  });
});

describe('videoKey', () => {
  it('is stable and hash-aware, so a video shared by two courses is probed once', () => {
    expect(videoKey({ id: '1152388247', hash: 'b5f48681c8' })).toBe('1152388247:b5f48681c8');
    expect(videoKey({ id: '1152388247', hash: null })).toBe('1152388247');
  });
});

describe('classifyProbe', () => {
  it('marks 200 as ok', () => {
    expect(classifyProbe({ status: 200 }).status).toBe('ok');
  });

  it('marks 403 unavailable — the exact code the dark onboarding videos return', () => {
    const verdict = classifyProbe({ status: 403 });
    expect(verdict.status).toBe('unavailable');
    expect(verdict.detail).toContain('403');
  });

  it.each([401, 404, 410])('marks %i unavailable', (code) => {
    expect(classifyProbe({ status: code }).status).toBe('unavailable');
  });

  it('NEVER marks a rate limit unavailable — that would flag every working lesson', () => {
    expect(classifyProbe({ status: 429 }).status).toBe('unchecked');
  });

  it.each([500, 502, 503])('leaves %i unchecked — Vimeo being down is not a broken video', (code) => {
    expect(classifyProbe({ status: code }).status).toBe('unchecked');
  });

  it('leaves a network error unchecked', () => {
    expect(classifyProbe({ error: 'ETIMEDOUT' }).status).toBe('unchecked');
  });

  it('treats a missing status as no information, not as a failure', () => {
    expect(classifyProbe({}).status).toBe('unchecked');
  });
});

describe('shouldAlert', () => {
  it('alerts when something new breaks', () => {
    expect(shouldAlert(['111'], ['111', '222'], [])).toBe(true);
  });

  it('alerts on the first break of all', () => {
    expect(shouldAlert([], ['111'], [])).toBe(true);
  });

  it('stays silent while the same set stays broken — a daily nag gets filtered', () => {
    expect(shouldAlert(['111', '222'], ['222', '111'], [])).toBe(false);
  });

  it('stays silent when a break is partially fixed but nothing new broke', () => {
    expect(shouldAlert(['111', '222'], ['111'], ['222'])).toBe(false);
  });

  it('sends the all-clear when every broken video is CONFIRMED playable', () => {
    expect(shouldAlert(['111', '222'], [], ['111', '222', '333'])).toBe(true);
  });

  it('sends NO all-clear when the videos were merely not checked', () => {
    // The false-alarm case: 218 probes all rate-limited, so nothing was broken
    // because nothing was checked. Absence of evidence is not recovery.
    expect(shouldAlert(['111', '222'], [], [])).toBe(false);
  });

  it('sends no all-clear when only some of the broken set was confirmed', () => {
    expect(shouldAlert(['111', '222'], [], ['111'])).toBe(false);
  });

  it('says nothing when there was never anything to say', () => {
    expect(shouldAlert([], [], ['111'])).toBe(false);
  });
});

describe('isInformative', () => {
  it('rejects the all-429 run that produced the false all-clear', () => {
    expect(isInformative(0, 218, 218)).toBe(false);
  });

  it('rejects a run where most probes were inconclusive', () => {
    expect(isInformative(80, 138, 218)).toBe(false);
  });

  it('accepts a normal run with a handful of inconclusive probes', () => {
    expect(isInformative(188, 5, 218)).toBe(true);
  });

  it('accepts a fully clean run', () => {
    expect(isInformative(218, 0, 218)).toBe(true);
  });

  it('rejects an empty run', () => {
    expect(isInformative(0, 0, 0)).toBe(false);
  });
});

describe('newlyBroken', () => {
  it('names only what changed', () => {
    expect(newlyBroken(['111'], ['111', '222', '333'])).toEqual(['222', '333']);
    expect(newlyBroken(['111'], ['111'])).toEqual([]);
  });
});

describe('mapWithConcurrency', () => {
  it('preserves input order regardless of completion order', async () => {
    const out = await mapWithConcurrency([30, 1, 20, 2], 4, async (ms) => {
      await new Promise((r) => setTimeout(r, ms));
      return ms;
    });
    expect(out).toEqual([30, 1, 20, 2]);
  });

  it('never exceeds the limit', async () => {
    let inFlight = 0;
    let peak = 0;
    await mapWithConcurrency(Array.from({ length: 25 }, (_, i) => i), 6, async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return null;
    });
    expect(peak).toBeLessThanOrEqual(6);
  });

  it('handles an empty list', async () => {
    expect(await mapWithConcurrency([], 6, async () => 1)).toEqual([]);
  });
});
