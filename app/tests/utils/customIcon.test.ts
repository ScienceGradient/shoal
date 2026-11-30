import { describe, expect, it } from "vitest";
import {
  CUSTOM_ICON_PREFIX,
  MAX_CUSTOM_ICON_LENGTH,
  isCustomIcon,
} from "@/utils/customIcon";
import { pngDataUri } from "../fixtures/customIcon";

describe("isCustomIcon", () => {
  it("accepts a PNG data URI within the size and dimension limits", () => {
    expect(isCustomIcon(pngDataUri(96, 96))).toBe(true);
    expect(isCustomIcon(pngDataUri(256, 1))).toBe(true);
  });

  it("rejects anything that is not our own PNG data URI", () => {
    expect(isCustomIcon("claude")).toBe(false);
    expect(isCustomIcon("data:image/svg+xml;base64,PHN2Zy8+")).toBe(false);
    expect(isCustomIcon("https://example.com/logo.png")).toBe(false);
    expect(isCustomIcon(undefined)).toBe(false);
    expect(isCustomIcon("")).toBe(false);
    // 前缀对、内容不是 PNG 文件头
    expect(isCustomIcon(`${CUSTOM_ICON_PREFIX}R0lGODlhAQABAAAAACw=`)).toBe(
      false,
    );
    expect(isCustomIcon(`${CUSTOM_ICON_PREFIX}!!!`)).toBe(false);
  });

  it("rejects other formats disguised with an IHDR marker at the PNG offsets", () => {
    // 浏览器按内容识别格式：这是一张 512×512 的 GIF，只是第 12 字节起凑出了 IHDR 和小尺寸
    const gif = [
      ..."GIF89a".split("").map((c) => c.charCodeAt(0)),
      0x00,
      0x02,
      0x00,
      0x02, // 512×512（小端）
      0,
      0,
      ..."IHDR".split("").map((c) => c.charCodeAt(0)),
      0,
      0,
      0,
      96,
      0,
      0,
      0,
      96,
      0x3b,
    ];
    expect(
      isCustomIcon(CUSTOM_ICON_PREFIX + btoa(String.fromCharCode(...gif))),
    ).toBe(false);

    // 签名对、IHDR 长度不是 13
    const header = atob(pngDataUri(96, 96).slice(CUSTOM_ICON_PREFIX.length));
    const badLength = header.slice(0, 11) + "\x0e" + header.slice(12);
    expect(isCustomIcon(CUSTOM_ICON_PREFIX + btoa(badLength))).toBe(false);
  });

  it("rejects icons that bypassed the save-time checks", () => {
    // 文件头声明的尺寸超限（解压炸弹的典型形态）
    expect(isCustomIcon(pngDataUri(50000, 50000))).toBe(false);
    expect(isCustomIcon(pngDataUri(0, 96))).toBe(false);
    // 超过长度上限
    const long = pngDataUri(96, 96) + "A".repeat(MAX_CUSTOM_ICON_LENGTH);
    expect(isCustomIcon(long)).toBe(false);
  });
});
