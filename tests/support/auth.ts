import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  ActivationStore,
  AuthUser,
  MfaStore,
  PasswordResetStore,
  UserStore,
} from "@/index";
import type { Express } from "express";

/** A row of {@link MemoryAuthStore}. */
export interface StoredUser extends AuthUser {
  mfaSecret?: string;
  mfaEnabled?: boolean;
}

/** Every auth port over plain maps, with only the methods each port requires. */
export class MemoryAuthStore
  implements UserStore, MfaStore, ActivationStore, PasswordResetStore
{
  users = new Map<string, StoredUser>();
  activation = new Map<string, { userId: string; expiresAt: number }>();
  reset = new Map<string, { userId: string; expiresAt: number }>();
  signupsAreActive = true;

  async findByEmail(email: string): Promise<StoredUser | null> {
    return [...this.users.values()].find((user) => user.email === email) ?? null;
  }
  async findById(id: string): Promise<StoredUser | null> {
    return this.users.get(id) ?? null;
  }
  async create(data: {
    email: string;
    passwordHash: string;
    name: string | null;
  }): Promise<StoredUser> {
    const user: StoredUser = {
      id: `u${this.users.size + 1}`,
      ...data,
      isActive: this.signupsAreActive,
      roles: ["user"],
    };
    this.users.set(user.id, user);
    return user;
  }
  async setSecret(userId: string, secret: string): Promise<void> {
    this.row(userId).mfaSecret = secret;
  }
  async getSecret(userId: string): Promise<string | null> {
    return this.users.get(userId)?.mfaSecret ?? null;
  }
  async setEnabled(userId: string, enabled: boolean): Promise<void> {
    this.row(userId).mfaEnabled = enabled;
  }
  async isEnabled(userId: string): Promise<boolean> {
    return this.users.get(userId)?.mfaEnabled ?? false;
  }
  async saveActivationToken(
    userId: string,
    hash: string,
    expiresAt: number,
  ): Promise<void> {
    this.activation.set(hash, { userId, expiresAt });
  }
  async findActivationToken(
    hash: string,
  ): Promise<{ userId: string; expiresAt: number } | null> {
    return this.activation.get(hash) ?? null;
  }
  async clearActivationToken(hash: string): Promise<void> {
    this.activation.delete(hash);
  }
  async activate(userId: string): Promise<void> {
    this.row(userId).isActive = true;
  }
  async findUserIdByEmail(email: string): Promise<string | null> {
    return (await this.findByEmail(email))?.id ?? null;
  }
  async saveResetToken(userId: string, hash: string, expiresAt: number): Promise<void> {
    this.reset.set(hash, { userId, expiresAt });
  }
  async findResetToken(
    hash: string,
  ): Promise<{ userId: string; expiresAt: number } | null> {
    return this.reset.get(hash) ?? null;
  }
  async clearResetToken(hash: string): Promise<void> {
    this.reset.delete(hash);
  }
  async updatePassword(userId: string, passwordHash: string): Promise<void> {
    this.row(userId).passwordHash = passwordHash;
  }

  /** The user, which every test creates before touching. */
  row(userId: string): StoredUser {
    const user = this.users.get(userId);
    if (!user) throw new Error(`No user ${userId}`);
    return user;
  }
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * The code an authenticator app shows, computed independently of the SDK.
 *
 * @param secret - The base32 secret.
 * @param stepOffset - Steps away from now, to get the previous or next code.
 * @returns The 6-digit code.
 */
export function authenticatorCode(secret: string, stepOffset = 0): string {
  const bits = [...secret]
    .map((char) => BASE32.indexOf(char).toString(2).padStart(5, "0"))
    .join("");
  const bytes = (bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + stepOffset));
  const digest = createHmac("sha1", Buffer.from(bytes)).update(counter).digest();
  const offset = (digest.at(-1) as number) & 0xf;
  const value = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, "0");
}

/** A response with its body already parsed. */
export interface Reply {
  status: number;
  headers: Headers;
  text: string;
  // biome-ignore lint/suspicious/noExplicitAny: each test asserts on its own shape.
  body: any;
}

/** A served application and a way to call it. */
export interface Client {
  base: string;
  port: number;
  server: Server;
  call(
    method: string,
    path: string,
    options?: {
      body?: unknown;
      raw?: string | Buffer;
      token?: string;
      headers?: Record<string, string>;
    },
  ): Promise<Reply>;
  close(): Promise<void>;
}

/**
 * Serve an application on a free local port.
 *
 * @param app - The application.
 * @returns The client; close it when the test ends.
 */
export async function serve(app: Express): Promise<Client> {
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    port,
    server,
    async call(method, path, options = {}) {
      const payload =
        options.raw ??
        (options.body === undefined ? undefined : JSON.stringify(options.body));
      const response = await fetch(base + path, {
        method,
        headers: {
          ...(options.body === undefined ? {} : { "content-type": "application/json" }),
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...options.headers,
        },
        ...(payload === undefined ? {} : { body: payload }),
      });
      const text = await response.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {}
      return { status: response.status, headers: response.headers, text, body };
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
