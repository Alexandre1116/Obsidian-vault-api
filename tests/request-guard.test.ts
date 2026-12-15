import { describe, it, expect } from "vitest";
import { isAllowedHost, isAllowedOrigin } from "../src/request-guard";

describe("isAllowedHost", () => {
  it("accepts loopback names on the server port", () => {
    expect(isAllowedHost("127.0.0.1:2768", 2768)).toBe(true);
    expect(isAllowedHost("localhost:2768", 2768)).toBe(true);
    expect(isAllowedHost("LOCALHOST:2768", 2768)).toBe(true);
    expect(isAllowedHost("[::1]:2768", 2768)).toBe(true);
  });

  it("rejects a DNS-rebinding hostname", () => {
    expect(isAllowedHost("attacker.example:2768", 2768)).toBe(false);
    expect(isAllowedHost("127.0.0.1.attacker.example:2768", 2768)).toBe(false);
    expect(isAllowedHost("localhost.attacker.example:2768", 2768)).toBe(false);
  });

  it("rejects another port, a missing header and a malformed one", () => {
    expect(isAllowedHost("127.0.0.1:9999", 2768)).toBe(false);
    expect(isAllowedHost("127.0.0.1", 2768)).toBe(false);
    expect(isAllowedHost(undefined, 2768)).toBe(false);
    expect(isAllowedHost("[::1", 2768)).toBe(false);
  });
});

describe("isAllowedOrigin", () => {
  it("allows requests with no Origin (bridge, curl, SDKs)", () => {
    expect(isAllowedOrigin(undefined)).toBe(true);
  });

  it("allows loopback origins on any port", () => {
    expect(isAllowedOrigin("http://localhost:6274")).toBe(true);
    expect(isAllowedOrigin("http://127.0.0.1:3000")).toBe(true);
    expect(isAllowedOrigin("http://[::1]:3000")).toBe(true);
  });

  it("rejects other origins, opaque origins and non-http schemes", () => {
    expect(isAllowedOrigin("https://evil.example")).toBe(false);
    expect(isAllowedOrigin("http://localhost.evil.example")).toBe(false);
    expect(isAllowedOrigin("null")).toBe(false);
    expect(isAllowedOrigin("file://")).toBe(false);
    expect(isAllowedOrigin("")).toBe(false);
  });
});
