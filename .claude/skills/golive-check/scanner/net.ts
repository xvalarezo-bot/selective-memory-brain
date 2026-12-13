// One test for "is this origin on this machine?", anchored at both ends, so a
// look-alike such as https://127.evil.com or http://localhost.example.com is
// never taken for the local stack.

const LOOPBACK = /^(?:(?:https?|wss?):\/\/)?(?:127\.(?:\d{1,3})\.(?:\d{1,3})\.(?:\d{1,3})|localhost|\[::1\])(?::\d{1,5})?\/?$/i;

/** True only for http(s)/ws(s) origins on 127.x.x.x, localhost or [::1], with an optional port and nothing after. */
export function isLoopbackOrigin(origin: string): boolean {
  if (!LOOPBACK.test(origin)) return false;
  const quad = /127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})/.exec(origin);
  return !quad || quad.slice(1).every(n => Number(n) <= 255);
}
