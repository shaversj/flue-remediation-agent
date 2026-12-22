import { Socket } from "node:net";
import { vi } from "vitest";
vi.spyOn(Socket.prototype, "connect").mockImplementation(() => {
  throw new Error("Unexpected network connection");
});
vi.stubGlobal("fetch", async () => {
  throw new Error("Unexpected HTTP request");
});
