import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
process.env.NEXTAUTH_SECRET = "test-secret";

import { kv } from "../src/lib/kv";
import { clearHerCreds, herCredsVersion, herCredsView, loadHerCreds, saveHerCreds, switchHerCreds } from "../src/lib/mirror/creds";

const K = "mirror:her-alpaca";

describe("her Alpaca keys: paper and live slots", () => {
  beforeEach(async () => {
    await kv().del(K);
  });

  it("reads the first version's single live account as the live slot, copied", async () => {
    // Save one live account in the new format, then rewrite it in the old single-account shape.
    await saveHerCreds("live", "AKOLDKEY0001ICLF", "oldsecret", "8192");
    const st = JSON.parse((await kv().get<string>(K)) as string);
    await kv().set(K, JSON.stringify({ keyId: st.live.keyId, enc: st.live.enc, live: true, savedAt: st.live.savedAt, account: "8192" }));
    const c = await loadHerCreds();
    expect(c).toMatchObject({ keyId: "AKOLDKEY0001ICLF", secret: "oldsecret", live: true, account: "8192" });
    const v = await herCredsView();
    expect(v).toMatchObject({ source: "dashboard", active: "live", live: true, account: "8192" });
    expect(v.slots.paper).toBeNull();
    expect(v.slots.live?.keyIdEnd).toBe("ICLF");
  });

  it("keeps both accounts, switches between them, and never shows a secret", async () => {
    expect(await saveHerCreds("live", "AKLIVE00000001", "livesecret", "8192")).toBe(true); // first keys: copied
    expect(await saveHerCreds("paper", "PKPAPER0000001", "papersecret", "5555")).toBe(false); // the other slot: not copied
    expect((await loadHerCreds())?.secret).toBe("livesecret");
    const v1 = await herCredsVersion();
    expect(await switchHerCreds("paper")).toBe(true);
    expect(await loadHerCreds()).toMatchObject({ keyId: "PKPAPER0000001", secret: "papersecret", live: false });
    expect(await herCredsVersion()).not.toBe(v1);
    const v = await herCredsView();
    expect(v.active).toBe("paper");
    expect(JSON.stringify(v)).not.toMatch(/secret/i);
    expect(JSON.stringify(await kv().get(K))).not.toMatch(/papersecret|livesecret/);
    // Removing the copied one falls back to the other.
    expect(await clearHerCreds("paper")).toBe(true);
    expect(await loadHerCreds()).toMatchObject({ live: true, secret: "livesecret" });
    // Removing the last one leaves none (env vars then).
    expect(await clearHerCreds("live")).toBe(true);
    expect(await loadHerCreds()).toBeNull();
    expect(await herCredsVersion()).toBe("env");
  });

  it("refuses to switch to an account with no keys", async () => {
    await saveHerCreds("live", "AKLIVE00000001", "livesecret", "8192");
    expect(await switchHerCreds("paper")).toBe(false);
    expect((await herCredsView()).active).toBe("live");
  });
});
