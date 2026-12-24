import { request as httpRequest } from "node:http";
import {
  ConflictException,
  MemorySessionStore,
  MessageCatalog,
  SessionService,
  createApp,
  getRequestId,
  makeSessionMiddleware,
  parseAcceptLanguage,
  parseCookies,
} from "@/index";
import type { Express } from "express";
import { afterEach, describe, expect, it } from "vitest";
import { type Client, serve } from "./support/auth";

let client: Client;

/** Serve what `createApp` builds around `configure`. */
async function start(
  configure: (app: Express) => void,
  options: Parameters<typeof createApp>[0] = {},
): Promise<Client> {
  client = await serve(await createApp({ ...options, configure }));
  return client;
}

afterEach(async () => {
  await client?.close();
});

describe("cookies", () => {
  it("keeps a value that is not valid percent-encoding", () => {
    expect(parseCookies("a=%E0%A4%A; b=ok%20then; c=100%")).toEqual({
      a: "%E0%A4%A",
      b: "ok then",
      c: "100%",
    });
  });

  it("does not fail the request over a malformed cookie", async () => {
    const service = new SessionService({ store: new MemorySessionStore() });
    await start((app) => {
      app.use(makeSessionMiddleware(service));
      app.get("/", (req, res) => {
        res.json({ user: req.session?.userId ?? null });
      });
    });
    const { token } = await service.create("u1");
    const reply = await client.call("GET", "/", {
      headers: { cookie: `tracker=%; sid=${token}` },
    });
    expect(reply).toMatchObject({ status: 200, body: { user: "u1" } });
    const malformed = await client.call("GET", "/", { headers: { cookie: "sid=%ZZ" } });
    expect(malformed).toMatchObject({ status: 200, body: { user: null } });
  });
});

describe("a request Express cannot read", () => {
  it("answers 400 to a path parameter it cannot decode", async () => {
    await start((app) => {
      app.get("/users/:id", (req, res) => {
        res.json({ id: req.params.id });
      });
    });
    const reply = await client.call("GET", "/users/%ZZ");
    expect(reply.status).toBe(400);
    expect(reply.body.code).toBe("INVALID_PATH");
    expect((await client.call("GET", "/users/caf%C3%A9")).body.id).toBe("café");
  });

  it("still answers 500 to a decoding failure of the application", async () => {
    await start((app) => {
      app.get("/", () => {
        decodeURIComponent("%");
      });
    });
    expect((await client.call("GET", "/")).status).toBe(500);
  });

  it("carries the request id and the CORS headers on a body it refuses", async () => {
    await start(() => {}, { corsOrigins: ["https://app.example"] });
    const reply = await client.call("POST", "/", {
      raw: "{not json",
      headers: {
        "content-type": "application/json",
        origin: "https://app.example",
        "x-request-id": "req-1",
      },
    });
    expect(reply.status).toBe(400);
    expect(reply.headers.get("x-request-id")).toBe("req-1");
    expect(reply.headers.get("access-control-allow-origin")).toBe("https://app.example");
  });

  it("keeps the request context through a body that arrives in pieces", async () => {
    await start((app) => {
      app.post("/", async (req, res) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        res.json({ id: getRequestId(), size: req.body.text.length });
      });
    });
    const body = JSON.stringify({ text: "x".repeat(50_000) });
    const reply = await new Promise<string>((resolve, reject) => {
      const outgoing = httpRequest(
        {
          port: client.port,
          host: "127.0.0.1",
          method: "POST",
          headers: { "content-type": "application/json", "x-request-id": "req-2" },
        },
        (response) => {
          let text = "";
          response.on("data", (chunk) => {
            text += chunk;
          });
          response.on("end", () => resolve(text));
        },
      );
      outgoing.on("error", reject);
      outgoing.write(body.slice(0, 10_000));
      setTimeout(() => outgoing.end(body.slice(10_000)), 20);
    });
    expect(JSON.parse(reply)).toEqual({ id: "req-2", size: 50_000 });
  });
});

describe("localized errors", () => {
  const catalog = new MessageCatalog(
    { TAKEN: { "pt-BR": "Já existe", es: "Ya existe" } },
    "pt-BR",
  );
  const conflict = (app: Express): void => {
    app.get("/", () => {
      throw new ConflictException({ message: "Taken", code: "TAKEN" });
    });
  };

  it("matches a regional key whatever its case", async () => {
    await start(conflict, { catalog });
    const detail = async (language: string): Promise<string> =>
      (await client.call("GET", "/", { headers: { "accept-language": language } })).body
        .detail;
    expect(await detail("es,pt-BR;q=0.5")).toBe("Ya existe");
    expect(await detail("PT-br")).toBe("Já existe");
    expect(catalog.negotiate("pt-br")).toBe("pt-BR");
    expect(catalog.resolve("TAKEN", "PT-BR")).toBe("Já existe");
  });

  it("falls back to the catalog's own default locale", async () => {
    const english = new MessageCatalog(
      { TAKEN: { en: "Already taken", pt: "Já existe" } },
      "pt",
    );
    await start(conflict, { catalog: english });
    const reply = await client.call("GET", "/", { headers: { "accept-language": "de" } });
    expect(reply.body.detail).toBe("Já existe");
  });

  it("lets the application override that default", async () => {
    const english = new MessageCatalog(
      { TAKEN: { en: "Already taken", pt: "Já existe" } },
      "pt",
    );
    await start(conflict, { catalog: english, errorHandling: { defaultLocale: "en" } });
    const reply = await client.call("GET", "/", { headers: { "accept-language": "de" } });
    expect(reply.body.detail).toBe("Already taken");
  });

  it("does not offer a language the client refuses", () => {
    expect(parseAcceptLanguage("pt;q=0, en;q=0.5")).toEqual(["en"]);
  });
});
