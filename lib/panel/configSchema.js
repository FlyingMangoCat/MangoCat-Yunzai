import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

/**
 * 配置项语义描述（schema）加载与应用
 *
 * 背景：面板原有 buildFields 只按 YAML 值的运行时类型推断控件（布尔→开关、数字→数字框），
 * 标签直接用英文键名、说明依赖 YAML 注释，枚举/数值缺少含义与单位，对非技术用户不友好。
 * 本模块提供一份独立维护的语义描述文件（config/default_config/_schema.yaml），
 * 按「文件 → 键路径」补充：中文标题、控件类型、枚举选项及含义、数值单位与范围、填写指引、敏感度。
 *
 * 设计原则：
 * - 描述文件是增强层，不是替代层：未登记的配置项一律回落原类型推断，缺文件/解析失败不阻断面板。
 * - 只描述结构语义，不存任何配置值：值仍从用户/默认 YAML 读取，写回仍走 configStore 的 Document API。
 * - 枚举用 label 承载含义，下拉直接显示「值：含义」，用户无需记数字代号。
 */

const SCHEMA_FILE = "config/default_config/_schema.yaml";

/** 已编译的描述缓存；文件缺失或解析失败时缓存 null，避免重复 IO 与重复报错 */
let cache;
let cacheMtime = 0;

/**
 * 读取并编译 schema 描述文件
 * 期望结构：
 *   <配置文件名，如 bot.yaml>:
 *     <键路径，如 updating.lockAutoResolve 或 log_level>:
 *       title: 中文名
 *       type: switch|enum|number|text|textarea|list（可省略，省略时按值类型推断）
 *       options: [{ value, label }]   # type=enum 时的选项及含义
 *       unit: 秒|毫秒|MB|...          # type=number 时的单位
 *       min: 0                        # 数值下限（仅提示，不硬拦）
 *       max: 86400                   # 数值上限（仅提示，不硬拦）
 *       hint: 填写指引/后果说明
 *       sensitive: true               # 标记敏感项（前端加「敏感」徽标）
 * @returns {Object|null} 编译后的 { 文件名: { 键路径: 描述 } }，不可用时返回 null
 */
export function loadSchema() {
  try {
    const stat = fs.statSync(SCHEMA_FILE);
    if (cache && stat.mtimeMs === cacheMtime) return cache;
    const text = fs.readFileSync(SCHEMA_FILE, "utf8");
    const parsed = YAML.parse(text) || {};
    const compiled = {};
    for (const [file, entries] of Object.entries(parsed)) {
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
      compiled[String(file)] = entries;
    }
    cache = compiled;
    cacheMtime = stat.mtimeMs;
    return cache;
  } catch {
    // 描述文件缺失或非法 YAML：返回 null，调用方回落原推断，不影响面板可用性
    cache = null;
    return null;
  }
}

/** 测试/热更用：丢弃缓存，下次读取重新编译 */
export function resetSchemaCache() {
  cache = undefined;
  cacheMtime = 0;
}

/**
 * 取某配置文件的语义描述表
 * @param {string} fileKey 配置文件相对路径（如 bot.yaml、group.yaml）
 * @returns {Object} { 键路径: 描述 }，无描述时返回空对象
 */
export function schemaForFile(fileKey) {
  const all = loadSchema();
  if (!all) return {};
  const base = path.basename(String(fileKey || ""));
  return all[base] || {};
}

/**
 * 把语义描述合并进已构建的字段树
 * 只增强、不重建：保留 configStore 原推断的 type/value/path，
 * 仅覆盖 title、补充 options/unit/min/max/hint/sensitive，
 * 并把 type 升级为描述声明的控件（如 number → enum 下拉）。
 * @param {Array} fields buildFields 产出的字段树（含 group 嵌套 children）
 * @param {Object} desc schemaForFile 产出的 { 键路径: 描述 }
 * @returns {Array} 增强后的新字段树（不修改入参）
 */
export function applySchema(fields, desc) {
  if (!Array.isArray(fields) || !desc || !Object.keys(desc).length) return fields;
  return fields.map((field) => {
    if (!field || typeof field !== "object") return field;

    // 分组节点：递归处理子字段，分组自身也允许被描述（如给整组一个中文标题）
    if (field.type === "group" && Array.isArray(field.children)) {
      const next = { ...field, children: applySchema(field.children, desc) };
      const own = desc[field.key];
      if (own?.title) next.label = own.title;
      return next;
    }

    // 叶子字段：按键路径精确匹配（path 数组转点号串，与描述文件键格式一致）
    const keyPath = Array.isArray(field.path) ? field.path.join(".") : String(field.key ?? "");
    const own = desc[keyPath];
    if (!own || typeof own !== "object") return field;

    const next = { ...field };
    if (own.title) {
      next.label = own.title;
      // 前端 switch 控件用 label 当开关文字，标题必须同步，否则开关仍显示英文键名
    }
    if (own.type) next.type = own.type;
    if (Array.isArray(own.options)) {
      next.options = own.options.map((o) => ({
        value: String(o.value ?? ""),
        label: o.label != null ? String(o.label) : String(o.value ?? ""),
      }));
      // 声明了选项即确保是下拉控件，避免描述漏写 type 时 options 不生效
      if (next.type !== "select") next.type = "select";
    }
    if (own.unit != null) next.unit = String(own.unit);
    if (own.min != null) next.min = Number(own.min);
    if (own.max != null) next.max = Number(own.max);
    if (own.hint) next.hint = String(own.hint);
    if (own.sensitive) next.sensitive = true;
    return next;
  });
}
