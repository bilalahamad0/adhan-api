const PushNotifier = require('../services/PushNotifier');

const { normalizePushEndpoint } = PushNotifier;

const APPLE = 'https://web.push.apple.com/QGuW3Yz9nPp-0aBcD_eFgHiJkLmNoPqRsTuVwXyZ';
const FCM = 'https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bH';
const MOZILLA = 'https://updates.push.services.mozilla.com/wpush/v2/gAAAAABl';
const EDGE = 'https://wns2-by3p.notify.windows.com/w/?token=BQYAAAD';

describe('normalizePushEndpoint', () => {
  test.each([APPLE, FCM, MOZILLA, EDGE])('accepts the push service endpoint %s', (endpoint) => {
    expect(normalizePushEndpoint(endpoint)).toBe(endpoint);
  });

  test.each([
    ['another site', 'https://attacker.example/collect'],
    ['plain http', 'http://web.push.apple.com/abc'],
    ['a push host as a subdomain of another site', 'https://web.push.apple.com.attacker.example/abc'],
    ['a push host in the path', 'https://attacker.example/web.push.apple.com/abc'],
    ['a push host as the username', 'https://web.push.apple.com@attacker.example/abc'],
    ['a lookalike suffix', 'https://evilpush.apple.com.attacker.example/abc'],
    ['the bare suffix domain', 'https://push.apple.com/abc'],
    ['a non-default port', 'https://fcm.googleapis.com:8443/fcm/send/abc'],
    ['an internal address', 'https://192.168.1.1/admin'],
    ['another scheme', 'file:///etc/passwd'],
    ['not a URL', 'not a url'],
    ['an empty string', ''],
  ])('rejects %s', (_name, endpoint) => {
    expect(normalizePushEndpoint(endpoint)).toBeNull();
  });

  test('rejects values that are not strings', () => {
    expect(normalizePushEndpoint(undefined)).toBeNull();
    expect(normalizePushEndpoint(null)).toBeNull();
    expect(normalizePushEndpoint({ href: APPLE })).toBeNull();
  });

  test('rejects an endpoint longer than 1024 characters', () => {
    expect(normalizePushEndpoint(`https://web.push.apple.com/${'a'.repeat(1024)}`)).toBeNull();
  });

  test('returns the canonical form, so a backslash cannot hide the real host', () => {
    // WHATWG URL reads `\` as `/`: the host is attacker.example, not Apple.
    expect(normalizePushEndpoint('https://attacker.example\\@web.push.apple.com/abc')).toBeNull();
    // Upper-case hosts are legal; the canonical form is what gets sent.
    expect(normalizePushEndpoint('https://WEB.PUSH.APPLE.COM/abc')).toBe('https://web.push.apple.com/abc');
  });
});

describe('PushNotifier sending', () => {
  const keys = { p256dh: 'p', auth: 'a' };

  function makeNotifier(subs) {
    const docs = subs.map((data) => ({ data: () => data, ref: { delete: jest.fn(async () => {}) } }));
    const notifier = new PushNotifier('', {});
    notifier._enabled = true;
    notifier._webpush = { sendNotification: jest.fn(async () => {}) };
    notifier._db = { collection: () => ({ get: async () => ({ empty: docs.length === 0, docs }) }) };
    return { notifier, docs };
  }

  let logSpy;
  let warnSpy;
  beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
  });

  test('pushes only to push service endpoints and reports the ones it skipped', async () => {
    const { notifier, docs } = makeNotifier([
      { endpoint: APPLE, keys },
      { endpoint: 'https://attacker.example/collect', keys },
      { endpoint: FCM, keys },
    ]);

    const sent = await notifier.notifyPrayer('Maghrib', { time: '8:31 PM' });

    expect(sent).toBe(2);
    const targets = notifier._webpush.sendNotification.mock.calls.map(([sub]) => sub.endpoint);
    expect(targets.sort()).toEqual([FCM, APPLE].sort());
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('skipped 1 subscription(s)'));
    // A skipped document is left in place; only the push service's 404/410 prunes.
    expect(docs[1].ref.delete).not.toHaveBeenCalled();
  });

  test('sends nothing when every stored endpoint is off the allowlist', async () => {
    const { notifier } = makeNotifier([{ endpoint: 'http://10.0.0.5/hook', keys }]);

    expect(await notifier.notifyAlert({ title: 'Disk low' })).toBe(0);
    expect(notifier._webpush.sendNotification).not.toHaveBeenCalled();
  });

  test('still prunes a real subscription the push service reports as gone', async () => {
    const { notifier, docs } = makeNotifier([{ endpoint: APPLE, keys }]);
    notifier._webpush.sendNotification.mockRejectedValueOnce({ statusCode: 410 });

    expect(await notifier.notifyPrayer('Fajr')).toBe(0);
    expect(docs[0].ref.delete).toHaveBeenCalledTimes(1);
  });
});
