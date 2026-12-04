import { describe, expect, test } from "bun:test";
import { chartFileHref, chartSize } from "./charts";

describe("charts", () => {
  test("取图地址用 chart_file_version 的 id", () => {
    expect(chartFileHref(42)).toBe("/api/v1/aip/charts/42/file");
  });

  test("大小", () => {
    expect(chartSize(10)).toBe("1 KB");
    expect(chartSize(300 * 1024)).toBe("300 KB");
    expect(chartSize(2.5 * 1024 * 1024)).toBe("2.5 MB");
  });
});
