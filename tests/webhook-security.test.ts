import { createHmac } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  WebhookSignatureVerifier,
  captureRawBody,
  createApp,
  getRawBody,
  makeTwilioWebhookRouter,
  makeWhatsAppWebhookRouter,
  validateTwilioSignature,
} from "@/index";
import express, { type Express } from "express";
import { afterEach, describe, expect, it } from "vitest";
import { type Client, serve } from "./support/auth";

const SECRET = "whsec_test";
let client: Client;

/** Serve what `createApp` builds around `configure`. */
async function start(configure: (app: Express) => void): Promise<Client> {
  client = await serve(await createApp({ configure }));
  return client;
}

/** The hex HMAC a provider would send for `body`. */
const sign = (body: string | Buffer): string =>
  createHmac("sha256", SECRET).update(body).digest("hex");

afterEach(async () => {
  await client?.close();
});

describe("webhook signatures", () => {
  const verifier = new WebhookSignatureVerifier(SECRET);
  const payload = '{ "amount": 10.0,\n  "text": "café" }';
  const hook = (app: Express): void => {
    app.post("/hook", verifier.middleware(), (req, res) => {
      res.json({ body: req.body });
    });
  };
  const post = (
    raw: string | Buffer,
    signature: string,
    headers: Record<string, string> = {},
  ) =>
    client.call("POST", "/hook", {
      raw,
      headers: {
        "content-type": "application/json",
        "x-signature": signature,
        ...headers,
      },
    });

  it("verifies the bytes that arrived when createApp already parsed them", async () => {
    await start(hook);
    const good = await post(payload, sign(payload));
    expect(good.status).toBe(200);
    expect(good.body.body).toEqual({ amount: 10, text: "café" });
  });

  it("refuses the signature of an empty body for a body that is not empty", async () => {
    await start(hook);
    expect((await post(payload, sign(""))).status).toBe(401);
    expect((await post(payload, "")).status).toBe(401);
    const empty = await client.call("POST", "/hook", {
      headers: { "x-signature": sign("") },
    });
    expect(empty.status).toBe(200);
  });

  it("reads bodies no parser touched", async () => {
    await start(hook);
    const xml = "<event/>";
    const type = { "content-type": "application/xml" };
    expect((await post(xml, sign(xml), type)).status).toBe(200);
    expect((await post(xml, sign(payload), type)).status).toBe(401);
  });

  it("verifies a compressed body by its content", async () => {
    await start(hook);
    const reply = await post(gzipSync(payload), sign(payload), {
      "content-encoding": "gzip",
    });
    expect(reply.status).toBe(200);
  });

  it("works on a bare Express app, before or without a parser", async () => {
    const app = express();
    hook(app);
    client = await serve(app);
    expect((await post(payload, sign(payload))).status).toBe(200);
    expect((await post(payload, sign("other"))).status).toBe(401);
  });

  it("reports a parser that threw the bytes away instead of guessing", async () => {
    const app = express();
    app.use(express.json());
    hook(app);
    client = await serve(app);
    const reply = await post(payload, sign(payload));
    expect(reply.status).toBe(500);
    expect(reply.text).toContain("captureRawBody");
  });

  it("works behind the application's own parser when it keeps the bytes", async () => {
    const app = express();
    app.use(express.json({ verify: captureRawBody }));
    hook(app);
    app.post("/raw", (req, res) => {
      res.json({ raw: getRawBody(req)?.toString() });
    });
    client = await serve(app);
    expect((await post(payload, sign(payload))).status).toBe(200);
    const raw = await client.call("POST", "/raw", { body: { a: 1 } });
    expect(raw.body.raw).toBe('{"a":1}');
  });

  it("refuses to be built without a secret", () => {
    expect(() => new WebhookSignatureVerifier("")).toThrow(/secret/);
    expect(() => new WebhookSignatureVerifier(Buffer.alloc(0))).toThrow(/secret/);
    expect(() => new WebhookSignatureVerifier(undefined as unknown as string)).toThrow(
      /secret/,
    );
  });
});

describe("messaging webhooks", () => {
  const onMessage = (): void => {};

  it("does not take an empty secret for no secret", () => {
    for (const secret of ["", undefined as unknown as string]) {
      expect(() => makeWhatsAppWebhookRouter({ onMessage, apiKey: secret })).toThrow(
        /apiKey/,
      );
      expect(() => makeTwilioWebhookRouter({ onMessage, authToken: secret })).toThrow(
        /authToken/,
      );
    }
    makeWhatsAppWebhookRouter({ onMessage });
    makeTwilioWebhookRouter({ onMessage });
  });

  it("never validates a Twilio signature without a token", () => {
    const forged = createHmac("sha1", "").update("https://a/x").digest("base64");
    expect(validateTwilioSignature("", "https://a/x", {}, forged)).toBe(false);
  });

  it("signs repeated Twilio parameters the way Twilio does", async () => {
    const received: string[] = [];
    await start((app) => {
      app.use(
        makeTwilioWebhookRouter({
          authToken: "token",
          publicUrl: "https://a/sms",
          onMessage: (message) => {
            received.push(message.from);
          },
        }),
      );
    });
    const signature = createHmac("sha1", "token")
      .update("https://a/smsBodyhiFrom+1Tag1Tag2")
      .digest("base64");
    const reply = await client.call("POST", "/sms/inbound", {
      raw: "Tag=2&Tag=1&Tag=2&From=%2B1&Body=hi",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": signature,
      },
    });
    expect(reply.status).toBe(200);
    expect(received).toEqual(["+1"]);

    const odd = await client.call("POST", "/sms/inbound", {
      raw: "Body[toString]=x",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": signature,
      },
    });
    expect(odd.status).toBe(401);
  });
});
