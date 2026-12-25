import {
  GitHubOAuthClient,
  GoogleOAuthClient,
  HTTPClient,
  OAuthError,
  type OAuthTokens,
  OIDCProvider,
  RetryPolicy,
} from "@/index";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { type Client, serve } from "./support/auth";

let provider: Client;

/** An HTTP client that sends every request to the local provider instead. */
class Redirected extends HTTPClient {
  override async request(
    method: string,
    url: string,
    init?: RequestInit,
  ): Promise<Response> {
    const { pathname } = new URL(url);
    return await super.request(method, provider.base + pathname, init);
  }
}

/** Serve one fixed answer to everything, and build a client of each kind on it. */
async function answering(
  body: unknown,
  status = 200,
): Promise<{
  google: GoogleOAuthClient;
  github: GitHubOAuthClient;
  oidc: OIDCProvider;
}> {
  const app = express();
  app.use((_req, res) => {
    res.status(status);
    if (typeof body === "string") res.type("html").send(body);
    else res.json(body);
  });
  provider = await serve(app);
  const options = {
    clientId: "id",
    clientSecret: "secret",
    redirectUri: "https://app/callback",
    httpClient: new Redirected({ retryPolicy: new RetryPolicy(0) }),
  };
  return {
    google: new GoogleOAuthClient(options),
    github: new GitHubOAuthClient(options),
    oidc: new OIDCProvider({
      ...options,
      authorizeUrl: "https://idp/authorize?p=B2C_1_login",
      tokenUrl: "https://idp/token",
      userinfoUrl: "https://idp/userinfo",
    }),
  };
}

const tokens = { accessToken: "t", tokenType: "Bearer" } as OAuthTokens;

afterEach(async () => {
  await provider?.close();
});

describe("exchangeCode", () => {
  it("refuses an error GitHub sends with a 200", async () => {
    const { github } = await answering({
      error: "bad_verification_code",
      error_description: "The code passed is incorrect or expired.",
    });
    const failure = github.exchangeCode("used");
    await expect(failure).rejects.toBeInstanceOf(OAuthError);
    await expect(failure).rejects.toMatchObject({
      statusCode: 502,
      details: { error: "bad_verification_code" },
    });
  });

  it("refuses an answer without a usable access token", async () => {
    for (const body of [{}, { access_token: "" }, { access_token: null }, [], null]) {
      const { google } = await answering(body);
      await expect(google.exchangeCode("c")).rejects.toBeInstanceOf(OAuthError);
      await provider.close();
    }
  });

  it("refuses an answer that is not JSON", async () => {
    const { google } = await answering("<h1>Maintenance</h1>");
    await expect(google.exchangeCode("c")).rejects.toBeInstanceOf(OAuthError);
  });

  it("still returns the tokens of a good answer", async () => {
    const { oidc } = await answering({ access_token: "abc", expires_in: 60 });
    expect(await oidc.exchangeCode("c")).toMatchObject({
      accessToken: "abc",
      tokenType: "Bearer",
      expiresIn: 60,
      refreshToken: null,
    });
  });
});

describe("fetchUser", () => {
  it("never makes up a subject", async () => {
    for (const body of [{ email: "a@x.com" }, { sub: null, id: "" }, { sub: {} }, []]) {
      const clients = await answering(body);
      for (const client of Object.values(clients)) {
        await expect(client.fetchUser(tokens)).rejects.toBeInstanceOf(OAuthError);
      }
      await provider.close();
    }
  });

  it("refuses an answer that is not JSON", async () => {
    const { oidc } = await answering("<h1>Maintenance</h1>");
    await expect(oidc.fetchUser(tokens)).rejects.toBeInstanceOf(OAuthError);
  });

  it("reads the subject of each provider", async () => {
    const { github, oidc } = await answering({ id: 42, login: "ana" });
    expect(await github.fetchUser(tokens)).toMatchObject({ subject: "42", name: "ana" });
    expect((await oidc.fetchUser(tokens)).subject).toBe("42");
  });
});

describe("buildAuthorizeUrl", () => {
  it("keeps the query an authorize endpoint already has", async () => {
    const { oidc } = await answering({});
    const url = new URL(oidc.buildAuthorizeUrl("s1"));
    expect(url.searchParams.get("p")).toBe("B2C_1_login");
    expect(url.searchParams.get("client_id")).toBe("id");
    expect(url.searchParams.get("state")).toBe("s1");
  });
});
