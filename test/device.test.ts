import { describe, expect, it } from "vitest";
import { deviceName } from "../src/device.js";

describe("deviceName", () => {
  it("uses BATON_DEVICE when set", () => {
    expect(deviceName({ BATON_DEVICE: "Studio" }, "other.local")).toBe("studio");
  });
  it("falls back to the hostname without .local, lowercase", () => {
    expect(deviceName({}, "My-MacBook.local")).toBe("my-macbook");
    expect(deviceName({ BATON_DEVICE: "" }, "mini")).toBe("mini");
  });
});
