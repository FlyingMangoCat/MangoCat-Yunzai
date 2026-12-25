import { readYamlSource, writeYamlSource } from "../../lib/panel/configStore.js";

/**
 * #设置 指令的配置项定义与读写
 *
 * 配置项清单是「命令名 → 配置文件 + 键路径 + 类型 + 敏感度」的静态映射，
 * 读写复用面板的 configStore（Document API 定点回写 + 写入锁 + 敏感字段留空不修改），
 * 保证群内指令与面板改的是同一份文件、同一套防写坏机制。
 *
 * 敏感度分层：
 * - sensitive: true 的项（密码/令牌/cookie/黑白名单/主人QQ）群内一律拒绝，
 *   不读取不回显不修改，只引导走面板或配置文件
 * - 未登记敏感标记的项按 SENSITIVE_KEY 正则兜底识别（键名含 pwd/token/cookie 等）
 */

/** 与面板一致的敏感键名识别（configStore 内部同名正则，此处兜底用） */
export const SENSITIVE_KEY = /(pass(word|wd)?|pwd|token|secret|api[_-]?key|apikey|cookie|credential)/i;

/**
 * 可配置项清单
 * type: switch 开关（开/关）| number 数值 | text 文本 | list 列表 | enum 枚举
 * group: 菜单分组（基础/登录/群组/更新/安全）
 * file: 配置文件名（configStore 的 fileKey）
 * path: 键路径数组
 */
const ITEMS = [
  // ---- 基础设置（bot.yaml）----
  { cmd: "日志", title: "日志等级", group: "基础", file: "bot.yaml", path: ["log_level"], type: "enum",
    options: ["trace", "debug", "info", "warn", "fatal", "mark", "error", "off"],
    hint: "日志输出粒度，日常用 info，排查问题临时调低" },
  { cmd: "过滤自己", title: "过滤自己的消息", group: "基础", file: "bot.yaml", path: ["ignore_self"], type: "switch",
    hint: "开启后机器人在群聊和频道中不回应自己发出的消息" },
  { cmd: "分片", title: "分片发送", group: "基础", file: "bot.yaml", path: ["resend"], type: "switch",
    hint: "被风控时尝试把长消息拆成多段发送" },
  { cmd: "上线推送", title: "上线推送欢迎消息", group: "基础", file: "bot.yaml", path: ["online_msg"], type: "switch",
    hint: "开启后机器人上线时给首位主人推送帮助消息" },
  { cmd: "推送冷却", title: "上线推送冷却", group: "基础", file: "bot.yaml", path: ["online_msg_exp"], type: "number", unit: "秒", min: 0,
    hint: "重复上线时此时间内不重复推送，86400 即一天一次" },

  // ---- 登录与账号（qq.yaml / other.yaml，敏感项标记拒绝群内操作）----
  { cmd: "密码", title: "QQ 密码", group: "登录", file: "qq.yaml", path: ["pwd"], type: "text", sensitive: true },
  { cmd: "协议", title: "登录协议", group: "登录", file: "qq.yaml", path: ["platform"], type: "enum",
    options: ["1", "2", "3", "4", "5", "6"],
    optionLabels: { 1: "安卓手机", 2: "iPad", 3: "安卓手表", 4: "MacOS", 5: "iPad（默认）", 6: "旧版安卓" },
    hint: "icqq 登录设备标识，一般保持默认，被风控时可尝试更换" },
  { cmd: "主人", title: "主人 QQ 号", group: "登录", file: "other.yaml", path: ["masterQQ"], type: "list", sensitive: true,
    hint: "主人拥有最高权限，仅可通过面板或配置文件修改" },
  { cmd: "私聊", title: "禁用私聊功能", group: "登录", file: "other.yaml", path: ["disablePrivate"], type: "switch",
    hint: "开启后私聊只接受 cookie 与抽卡链接（主人不受限制）" },

  // ---- 群组设置（group.yaml 默认段）----
  { cmd: "群冷却", title: "群聊指令冷却", group: "群组", file: "group.yaml", path: ["default", "groupCD"], type: "number", unit: "毫秒", min: 0,
    hint: "群聊中所有指令的操作冷却时间，0 表示无限制" },
  { cmd: "个人冷却", title: "个人操作冷却", group: "群组", file: "group.yaml", path: ["default", "singleCD"], type: "number", unit: "毫秒", min: 0,
    hint: "群聊中单个用户的操作冷却时间" },
  { cmd: "仅@", title: "仅响应 @ 消息", group: "群组", file: "group.yaml", path: ["default", "onlyReplyAt"], type: "enum",
    options: ["0", "1"], optionLabels: { 0: "否，响应全部消息", 1: "是，仅响应主动 @ 的消息" },
    hint: "开启后减少无关回复，降低刷屏与风控风险" },
  { cmd: "表情权限", title: "添加表情权限", group: "群组", file: "group.yaml", path: ["default", "imgAddLimit"], type: "enum",
    options: ["0", "1", "2"], optionLabels: { 0: "所有群员", 1: "仅群管理员", 2: "仅主人" },
    hint: "控制谁可以向表情包库添加表情" },
  { cmd: "表情大小", title: "表情图片大小限制", group: "群组", file: "group.yaml", path: ["default", "imgMaxSize"], type: "number", unit: "MB", min: 0,
    hint: "添加表情时的图片体积上限，默认 2MB" },
  { cmd: "私聊表情", title: "允许私聊添加表情", group: "群组", file: "group.yaml", path: ["default", "addPrivate"], type: "enum",
    options: ["0", "1"], optionLabels: { 0: "禁止", 1: "允许" },
    hint: "是否允许通过私聊添加表情" },

  // ---- 更新器（bot.yaml updating 段）----
  { cmd: "锁文件处理", title: "锁文件冲突自动处理", group: "更新", file: "bot.yaml", path: ["updating", "lockAutoResolve"], type: "switch",
    hint: "关闭后更新时锁文件冲突不再自动取远端版本，一律保留待手动处理" },
  { cmd: "自动装依赖", title: "更新后自动安装依赖", group: "更新", file: "bot.yaml", path: ["updating", "installDeps"], type: "switch",
    hint: "关闭后更新只拉取代码不安装依赖，依赖变化时需手动 pnpm install" },

  // ---- 安全守卫（other.yaml，开关类低敏可群内操作）----
  { cmd: "数据保护", title: "数据保护层", group: "安全", file: "other.yaml", path: ["dataGuard"], type: "switch",
    hint: "拦截插件删除核心目录等危险操作，关闭后不推荐" },
  { cmd: "命令保护", title: "命令执行保护层", group: "安全", file: "other.yaml", path: ["cmdGuard"], type: "switch",
    hint: "拦截插件执行 rm 删核心目录、curl|bash 远程脚本等危险命令" },
  { cmd: "后门清洗", title: "插件后门清洗", group: "安全", file: "other.yaml", path: ["pluginScan"], type: "switch",
    hint: "加载插件时自动检测并删除源码中的硬编码后门" },
];

/** 完整配置项清单（含敏感标记兜底） */
export function buildItems() {
  return ITEMS.map((item) => ({
    ...item,
    sensitive: item.sensitive || SENSITIVE_KEY.test(item.path[item.path.length - 1]),
  }));
}

/** 读单项当前值；读不到（文件缺失/键不存在）返回 undefined */
export function readValue(item) {
  try {
    const result = readYamlSource("yunzai", item.file);
    return getByPath(result.fields, item.path);
  } catch {
    return undefined;
  }
}

/** 在字段树里按键路径找值（fields 是 configStore 构建的表单描述，含 value） */
function getByPath(fields, pathArr) {
  let node = fields;
  for (const key of pathArr) {
    if (!Array.isArray(node)) return undefined;
    const found = node.find((f) => f.key === key);
    if (!found) return undefined;
    if (found.type === "group") {
      node = found.children || [];
      continue;
    }
    return found.value;
  }
  return undefined;
}

/**
 * 写单项值：先按类型把字符串入参转成目标类型，再走 configStore 定点回写
 * @returns {{ok: true} | {ok: false, message: string}}
 */
export function writeValue(item, raw) {
  let value;
  try {
    value = coerce(item, raw);
  } catch (err) {
    return { ok: false, message: err.message || String(err) };
  }
  try {
    writeYamlSource("yunzai", item.file, [{ path: item.path, value }]);
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err.message || String(err) };
  }
}

/** 按配置项类型把入参转成写入值，类型不符抛可读错误；导出供回归测试驱动 */
export function coerceForTest(item, raw) {
  return coerce(item, raw);
}

function coerce(item, raw) {
  const text = String(raw ?? "").trim();
  switch (item.type) {
    case "switch":
      return /^(开|开启|on|true|1)$/i.test(text) ? true : /^(关|关闭|off|false|0)$/i.test(text) ? false : fail("请输入 开 或 关");
    case "number": {
      if (!/^-?\d+(\.\d+)?$/.test(text)) fail(`请输入数字${item.unit ? `（单位：${item.unit}）` : ""}`);
      const n = Number(text);
      if (item.min !== undefined && n < item.min) fail(`不能小于 ${item.min}`);
      if (item.max !== undefined && n > item.max) fail(`不能大于 ${item.max}`);
      return n;
    }
    case "enum": {
      const options = (item.options || []).map(String);
      // 允许填序号（1 基）或选项值本身
      const idx = options.indexOf(text);
      if (idx >= 0) return item.type === "enum" && isNumericOption(item) ? Number(text) : text;
      const numIdx = Number(text);
      if (Number.isInteger(numIdx) && numIdx >= 1 && numIdx <= options.length) {
        const opt = options[numIdx - 1];
        return isNumericOption(item) ? Number(opt) : opt;
      }
      fail(`可选值：${options.map((o, i) => `${i + 1}.${item.optionLabels?.[o] ? `${o}(${item.optionLabels[o]})` : o}`).join("、")}`);
      break;
    }
    case "list":
      return text.split(/[\n,，\s]+/).map((i) => i.trim()).filter(Boolean);
    default:
      if (!text) fail("内容不能为空");
      return text;
  }
}

/** 枚举选项是否为数字值（写入时保持数字类型，避免 platform 被写成字符串） */
function isNumericOption(item) {
  return (item.options || []).every((o) => /^\d+$/.test(String(o)));
}

function fail(message) {
  throw new Error(message);
}

/** 把当前值转成给人看的文字（开关→开/关，列表→逗号连接，枚举→带含义） */
export function toText(item, value) {
  if (value === undefined || value === null || value === "") return "（未设置）";
  if (item.type === "switch") return value ? "开" : "关";
  if (Array.isArray(value)) return value.join("、") || "（空）";
  if (item.type === "enum" && item.optionLabels?.[String(value)]) {
    return `${value}（${item.optionLabels[String(value)]}）`;
  }
  return `${value}${item.unit ? item.unit : ""}`;
}
