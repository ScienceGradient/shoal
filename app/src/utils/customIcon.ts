/**
 * 用户上传的供应商图标。
 *
 * 图片在这里统一重新编码成 96×96 的 PNG，以 data URI 存进 `provider.icon`，
 * 随行数据一起同步、复制。原始文件（SVG、带 EXIF 的 JPEG 等）永远不进库：
 * SVG 只经 <img> 加载（不执行脚本、不加载外部资源），再画到 canvas 上转成像素。
 * 后端 `services/provider/icon.rs` 按同样的前缀和长度上限再校验一次。
 */

export const CUSTOM_ICON_PREFIX = "data:image/png;base64,";

/** 整个 data URI 的长度上限，和后端的 `MAX_CUSTOM_ICON_LENGTH` 一致 */
export const MAX_CUSTOM_ICON_LENGTH = 64 * 1024;

/** 宽高上限，和后端的 `MAX_CUSTOM_ICON_DIMENSION` 一致 */
const MAX_CUSTOM_ICON_DIMENSION = 256;

/** PNG 签名 + IHDR 块长度（固定 13）+ 块类型，共 16 字节 */
const PNG_HEADER_PREFIX = "\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR";

/**
 * 能不能当自定义图标渲染。
 *
 * 渲染前的兜底：SQL 导入、云同步、旧版写入都可能绕过保存时的校验，这里按同样的
 * 长度上限检查，再从 PNG 文件头读出宽高，挡住「体积小、声明尺寸巨大」的图片。
 * 不合格的值当作没有图标，显示首字母。
 */
export function isCustomIcon(icon?: string | null): icon is string {
  if (
    !icon ||
    !icon.startsWith(CUSTOM_ICON_PREFIX) ||
    icon.length > MAX_CUSTOM_ICON_LENGTH
  ) {
    return false;
  }
  // PNG 前 24 字节：签名 8 + IHDR 块长度 4 + 类型 4 + 宽 4 + 高 4，正好 32 个 base64 字符
  let header: string;
  try {
    header = atob(
      icon.slice(CUSTOM_ICON_PREFIX.length, CUSTOM_ICON_PREFIX.length + 32),
    );
  } catch {
    return false;
  }
  // 浏览器按内容识别图片格式，不看 data URI 声明的类型：签名不对的内容（比如伪装的 GIF）
  // 会按它真实的格式解码，下面从 IHDR 读出的宽高就不算数了
  if (header.length < 24 || !header.startsWith(PNG_HEADER_PREFIX)) return false;
  const readU32 = (offset: number) =>
    ((header.charCodeAt(offset) << 24) |
      (header.charCodeAt(offset + 1) << 16) |
      (header.charCodeAt(offset + 2) << 8) |
      header.charCodeAt(offset + 3)) >>>
    0;
  const width = readU32(16);
  const height = readU32(20);
  return (
    width > 0 &&
    height > 0 &&
    width <= MAX_CUSTOM_ICON_DIMENSION &&
    height <= MAX_CUSTOM_ICON_DIMENSION
  );
}
