import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { RedmineClient } from "../src/redmine.js";
import { createServer } from "../src/tools.js";

export interface Connected {
  client: Client;
  call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string; data: any }>;
  close: () => Promise<void>;
}

export async function connect(baseUrl: string, apiKey: string, timeoutMs = 5000, extraHeaders: Record<string, string> = {}): Promise<Connected> {
  const redmine = new RedmineClient({ baseUrl, apiKey, timeoutMs, extraHeaders });
  const server = createServer(redmine);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
    const text = r.content.map((c) => c.text).join("\n");
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    return { isError: r.isError === true, text, data };
  };
  return {
    client,
    call,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}
