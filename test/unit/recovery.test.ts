// The tab's mark that asks for a new password after a reset link: whose it is,
// that saving clears it, and that other tabs hear about it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { clearRecovering, isRecovering, markRecovering, onRecoveryDoneElsewhere, recoveringAccount, recoveryDone } from "../../web/src/recovery.js";

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; }, clear: () => m.clear(), key: i => [...m.keys()][i] ?? null,
    getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: k => { m.delete(k); },
  };
}
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

test("the mark names one account and applies to it only", () => {
  const s = memoryStorage();
  assert.equal(recoveringAccount(s), null);
  markRecovering(A, s);
  assert.equal(recoveringAccount(s), A);
  assert.equal(isRecovering(A, s), true);
  assert.equal(isRecovering(B, s), false, "another account signed in here is never asked");
  assert.equal(isRecovering(undefined, s), false);
  clearRecovering(s);
  assert.equal(isRecovering(A, s), false);
});

test("the old unnamed mark doesn't count", () => {
  const s = memoryStorage();
  s.setItem("password-recovery", "1");
  assert.equal(recoveringAccount(s), null);
});

test("saving clears this tab's mark and tells the other tabs; only the same account's tabs stop asking", async () => {
  const mine = memoryStorage(), sameAccount = memoryStorage(), otherAccount = memoryStorage();
  markRecovering(A, mine); markRecovering(A, sameAccount); markRecovering(B, otherAccount);
  const heard: string[] = [];
  const stopSame = onRecoveryDoneElsewhere(id => heard.push(`same:${id}`), sameAccount);
  const stopOther = onRecoveryDoneElsewhere(id => heard.push(`other:${id}`), otherAccount);
  recoveryDone(A, mine);
  assert.equal(recoveringAccount(mine), null, "cleared at once, before any message");
  for (let i = 0; i < 50 && !heard.length; i++) await new Promise(r => setTimeout(r, 10));
  await new Promise(r => setTimeout(r, 30));
  stopSame(); stopOther();
  assert.deepEqual(heard, [`same:${A}`]);
  assert.equal(recoveringAccount(sameAccount), null);
  assert.equal(recoveringAccount(otherAccount), B, "another account's tab keeps its own mark");
});
