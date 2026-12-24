/**
 * EmailUtils over a real SMTP conversation, with the installed `nodemailer`.
 *
 * The peer range has no upper bound, so this is what shows a new major still works.
 */

import { type AddressInfo, type Server, createServer } from "node:net";
import { EmailUtils } from "@/index";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** What the server heard. */
interface Received {
  commands: string[];
  body: string;
}

/** The reply to one SMTP command. */
function replyTo(line: string): string {
  if (/^EHLO/i.test(line)) return "250-local\r\n250 AUTH PLAIN\r\n";
  if (/^AUTH/i.test(line)) return "235 ok\r\n";
  if (/^DATA/i.test(line)) return "354 go ahead\r\n";
  if (/^QUIT/i.test(line)) return "221 bye\r\n";
  return "250 ok\r\n";
}

/** A server that accepts every message and records the conversation. */
function smtpServer(received: Received): Server {
  return createServer((socket) => {
    let pending = "";
    let inBody = false;
    socket.on("error", () => undefined);
    socket.write("220 local\r\n");
    socket.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      const lines = pending.split("\r\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (inBody) {
          inBody = line !== ".";
          if (inBody) received.body += `${line}\n`;
          else socket.write("250 ok\r\n");
          continue;
        }
        received.commands.push(line);
        inBody = /^DATA/i.test(line);
        socket.write(replyTo(line));
      }
    });
  });
}

describe("EmailUtils over SMTP", () => {
  let received: Received;
  let server: Server;

  beforeEach(async () => {
    received = { commands: [], body: "" };
    server = smtpServer(received);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it("authenticates and delivers text and HTML to every recipient", async () => {
    const email = new EmailUtils({
      host: "127.0.0.1",
      port: (server.address() as AddressInfo).port,
      from: "from@example.com",
      user: "user",
      password: "secret",
    });
    await email.send({
      to: ["one@example.com", "two@example.com"],
      subject: "Olá",
      text: "plain",
      html: "<b>rich</b>",
    });

    const talk = received.commands.join("\n");
    expect(talk).toMatch(/^AUTH PLAIN/m);
    expect(talk).toContain("MAIL FROM:<from@example.com>");
    expect(talk).toContain("RCPT TO:<one@example.com>");
    expect(talk).toContain("RCPT TO:<two@example.com>");
    expect(received.body).toContain("text/plain");
    expect(received.body).toContain("<b>rich</b>");
    expect(received.body).toMatch(/^Subject: =\?UTF-8\?/m);
  });
});
