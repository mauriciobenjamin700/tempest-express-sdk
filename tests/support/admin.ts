/**
 * Boots an admin panel over an in-memory database and drives it the way a browser
 * does: cookies kept, redirects not followed, forms posted as they were rendered.
 */

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type AdminRouterOptions,
  AdminSite,
  BaseRepository,
  BaseUserModel,
  type ModelClass,
  PasswordUtils,
  UserModelAuthBackend,
  column,
  createApp,
  createTestDatabase,
  makeAdminRouter,
} from "@/index";
import type { AsyncEngine } from "tempest-db-js";

/** The operators' table. */
export class OperatorModel extends BaseUserModel {
  static override tablename = "operator";
  name = column.varchar(120).notNull();
}

/** A control as the page renders it. */
export interface RenderedControl {
  /** The tag, lowercased. */
  tag: string;
  /** Every attribute, entities decoded; a bare attribute reads `""`. */
  attributes: Record<string, string>;
  /** What the control holds: its `value`, its text, or its selected option. */
  value: string;
  /** The values of a `<select>`'s options. */
  options: string[];
}

/** A signed-in operator. */
export interface AdminClient {
  /** Request a path, sending the session cookie. */
  get(path: string): Promise<Response>;
  /** Request a path and return its body. */
  page(path: string): Promise<string>;
  /** Post a form, adding the CSRF token. */
  post(path: string, fields: Record<string, string | string[]>): Promise<Response>;
  /** Post a multipart form, adding the CSRF token. */
  upload(path: string, fields: Record<string, string | File>): Promise<Response>;
  /** Post back the page's form untouched but for `changes`, as a browser would. */
  resubmit(
    path: string,
    changes?: Record<string, string | null>,
    action?: string,
  ): Promise<Response>;
}

/** A running panel. */
export interface AdminHarness {
  /** The database engine. */
  engine: AsyncEngine;
  /** A repository over a model. */
  // biome-ignore lint/suspicious/noExplicitAny: rows of models the caller declares.
  rows<C extends ModelClass>(model: C): any;
  /** Sign an operator in. */
  signIn(name?: string): Promise<AdminClient>;
  /** Stop the server and drop the database. */
  close(): Promise<void>;
}

/** Decode the entities the templates write. */
export function decode(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Read every named control of a page, keyed by name. */
export function controls(html: string): Record<string, RenderedControl> {
  const found: Record<string, RenderedControl> = {};
  const pattern =
    /<input\b([^>]*)>|<textarea\b([^>]*)>([\s\S]*?)<\/textarea>|<select\b([^>]*)>([\s\S]*?)<\/select>/g;
  for (const match of html.matchAll(pattern)) {
    const source = match[1] ?? match[2] ?? match[4] ?? "";
    const attributes: Record<string, string> = {};
    for (const [, name, value] of source.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
      attributes[name as string] = decode(value ?? "");
    }
    if (attributes.name === undefined) continue;
    const options = [
      ...(match[5] ?? "").matchAll(/<option value="([^"]*)"( selected)?/g),
    ].map((option) => ({
      value: decode(option[1] as string),
      selected: option[2] !== undefined,
    }));
    found[attributes.name] = {
      tag: match[0].slice(1).split(/[\s>]/)[0] as string,
      attributes,
      value:
        match[5] !== undefined
          ? ((options.find((option) => option.selected) ?? options[0])?.value ?? "")
          : match[3] !== undefined
            ? decode(match[3])
            : (attributes.value ?? ""),
      options: options.map((option) => option.value),
    };
  }
  return found;
}

/** Return the messages next to the fields and above the form. */
export function errorsOn(html: string): string[] {
  return [
    ...html.matchAll(/class="tempest-admin-form__(?:error|field-error)"[^>]*>([^<]*)/g),
  ].map((match) => decode(match[1] as string));
}

/**
 * Boot a panel.
 *
 * @param setup - The models to create, how to register them, and the router's
 *   options.
 * @returns The harness.
 */
export async function bootAdmin(setup: {
  models: ModelClass[];
  configure: (site: AdminSite) => void;
  options?: Partial<AdminRouterOptions>;
}): Promise<AdminHarness> {
  const db = createTestDatabase([OperatorModel, ...setup.models]);
  const passwords = new PasswordUtils(4);
  const hashedPassword = await passwords.hash("hunter2hunter2");
  const operators = new BaseRepository(OperatorModel, db.session());

  const site = new AdminSite({ title: "Panel" });
  setup.configure(site);
  const app = await createApp({
    configure: (router) => {
      router.use(
        makeAdminRouter(site, {
          engine: db.engine,
          authBackend: new UserModelAuthBackend(OperatorModel, { passwords }),
          secretKey: "a-test-secret-that-is-long-enough-32",
          cookieSecure: false,
          showMetrics: false,
          ...setup.options,
        }),
      );
    },
  });
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** Sign an operator in, creating it first. */
  async function signIn(name = "root"): Promise<AdminClient> {
    const email = `${name}@example.com`;
    await operators.create({
      email,
      hashedPassword,
      isAdmin: true,
      name,
      lastLoginAt: null,
    });
    const login = await fetch(`${base}/admin/login`, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ identifier: email, password: "hunter2hunter2" }),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const send = (path: string, init: RequestInit = {}): Promise<Response> =>
      fetch(`${base}${path}`, { ...init, headers: { cookie }, redirect: "manual" });
    const page = async (path: string): Promise<string> => (await send(path)).text();
    const token = controls(await page("/admin")).csrf_token?.value ?? "";

    const post: AdminClient["post"] = (path, fields) => {
      const body = new URLSearchParams();
      for (const [key, value] of Object.entries({ csrf_token: token, ...fields })) {
        for (const item of [value].flat()) body.append(key, item);
      }
      return send(path, { method: "POST", body });
    };
    const upload: AdminClient["upload"] = (path, fields) => {
      const body = new FormData();
      body.append("csrf_token", token);
      for (const [key, value] of Object.entries(fields)) body.append(key, value);
      return send(path, { method: "POST", body });
    };
    return {
      get: send,
      page,
      post,
      upload,
      resubmit: async (path, changes = {}, action = path) => {
        const fields: Record<string, string> = {};
        for (const [key, control] of Object.entries(controls(await page(path)))) {
          const { type, checked } = control.attributes;
          if (type === "file" || (type === "checkbox" && checked === undefined)) continue;
          fields[key] =
            control.tag === "textarea"
              ? control.value.replace(/^\r?\n/, "").replace(/\r?\n/g, "\r\n")
              : control.value.replace(/[\r\n]/g, "");
        }
        for (const [key, value] of Object.entries(changes)) {
          if (value === null) delete fields[key];
          else fields[key] = value;
        }
        return post(action, fields);
      },
    };
  }

  return {
    engine: db.engine,
    rows: (model) => new BaseRepository(model, db.session()),
    signIn,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await db.close();
    },
  };
}
