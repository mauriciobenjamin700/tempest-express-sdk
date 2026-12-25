import { WebPushDispatcher, loadSettings, webPushSettingsShape, z } from "@/index";
import { beforeEach, describe, expect, it, vi } from "vitest";
import webpush from "web-push";

vi.mock("web-push", () => ({
  default: {
    setVapidDetails: vi.fn(),
    sendNotification: vi.fn(async () => ({ statusCode: 201 })),
  },
}));

const subscription = {
  endpoint: "https://push.example/1",
  keys: { p256dh: "k", auth: "a" },
};
const keys = { subject: "mailto:a@example.com", publicKey: "pub", privateKey: "priv" };

describe("how long the push service keeps a notification", () => {
  beforeEach(() => {
    vi.mocked(webpush.sendNotification).mockClear();
  });

  /** The options `web-push` was called with. */
  const sent = (): unknown => vi.mocked(webpush.sendNotification).mock.lastCall?.[2];

  it("is what WEBPUSH_DEFAULT_TTL_SECONDS says, unless one push says otherwise", async () => {
    const settings = loadSettings(z.object(webPushSettingsShape), {
      WEBPUSH_DEFAULT_TTL_SECONDS: "120",
    });
    const push = new WebPushDispatcher({
      ...keys,
      ttlSeconds: settings.WEBPUSH_DEFAULT_TTL_SECONDS,
    });
    await push.send(subscription, { title: "Hello" });
    expect(sent()).toEqual({ TTL: 120 });
    await push.send(subscription, { title: "Code" }, { ttlSeconds: 0 });
    expect(sent()).toEqual({ TTL: 0 });
  });

  it("is left to web-push when nobody says it", async () => {
    await new WebPushDispatcher(keys).send(subscription, { title: "Hello" });
    expect(sent()).toEqual({});
  });
});
