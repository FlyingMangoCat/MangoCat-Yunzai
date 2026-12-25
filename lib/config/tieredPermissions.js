import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { acquireConfigLock } from "./configLock.js";

/**
 * 分级权限（tiered permissions）
 *
 * 在「主人 / 非主人」二元判定之上提供可选的功能分级：主人是顶级，不可降级、
 * 不可被任何配置移除；主人之下可配置若干级别，每级声明可用的功能域。
 *
 * 安全与兼容底线（违反任意一条即视为缺陷）：
 * - 默认关闭：未开启分级时，判定结果与既有 isMaster 完全一致，不开任何管理员/群主
 * - 主人不可降级：所有级别的 members 强制并入 masterQQ，主人永远满足任何级别
 * - 身份关键词白名单：owner/admin 只在该级别 enable 且 allow 含此关键词才生效，
 *   默认配置不授权任何群身份，避免升级后群管突然能操作机器人
 * - 防提权：级别配置经冻结快照读取，插件改配置/覆盖方法无法越权
 * - 全量审计：级别变更写 data/panel/audit.log，主人可在面板查看
 *
 * 配置文件：config/config/permissions.yaml（用户配置，缺省读 default_config 模板）
 * 结构：
 *   enable: false            # 总开关，默认关闭
 *   levels:
 *     - id: level1          # 级别标识（自定义级别用自定义 id）
 *       name: 一级管理员     # 显示名；成员被改动后面板可显示"自定义"
 *       features: [...]     # 可用功能域，缺省 = 全部默认功能域
 *       members: []         # 成员 QQ 号（主人自动并入，无需填写）
 *       allow: []           # 可选群身份关键词：owner / admin（仅 enable 后生效）
 */

const USER_FILE = "config/config/permissions.yaml";
const DEF_FILE = "config/default_config/permissions.yaml";
const AUDIT_FILE = "data/panel/audit.log";
/** 变更备份目录：每次写入前留存旧版本，供面板回滚 */
const BACKUP_DIR = "data/panel_backup/permissions";

/** 默认功能域：预置档位用，主人不受此限制（主人永远全量） */
export const DEFAULT_FEATURES = [
  "config.read",
  "config.write",
  "group.manage",
  "push.manage",
  "plugin.install",
  "plugin.manage",
  "log.read",
];

/** 身份关键词 → 群成员属性；仅当总开关开启且该级别 allow 含此关键词才生效 */
const IDENTITY_PROBE = {
  owner: (e) => e?.member?.is_owner === true,
  admin: (e) => e?.member?.is_owner === true || e?.member?.is_admin === true,
};

let snapshot = null;
let snapshotMtime = 0;

function readText(file) {
  return fs.readFileSync(file, "utf8");
}

/** 归一化 QQ 号列表：去空白、去空项、字符串化、去重 */
function normalizeIds(list) {
  const arr = Array.isArray(list) ? list : list ? [list] : [];
  return [...new Set(arr.map((i) => String(i ?? "").trim()).filter(Boolean))];
}

/** 主人名单：复用 cfg 的不可覆盖快照，拿不到时回落直接读文件 */
function readMasterIds() {
  try {
    const cfg = global.cfg;
    if (cfg?.masterQQ) return normalizeIds(cfg.masterQQ);
  } catch {}
  try {
    const file = fs.existsSync(USER_FILE) ? USER_FILE : DEF_FILE;
    const doc = YAML.parse(readText(file) || "") || {};
    return normalizeIds(doc.masterQQ);
  } catch {
    return [];
  }
}

/** 默认关闭形态：任何判定都只认主人 */
function disabledShape(masterIds) {
  return Object.freeze({ enable: false, levels: Object.freeze([]), masterIds: Object.freeze(masterIds) });
}

/** 编译并冻结权限配置；文件非法时返回"默认关闭"的安全形态 */
function compile(text, masterIds) {
  let doc;
  try {
    doc = YAML.parse(text || "") || {};
  } catch {
    return disabledShape(masterIds);
  }
  const enable = doc.enable === true;
  const levels = (Array.isArray(doc.levels) ? doc.levels : [])
    .filter((l) => l && typeof l === "object" && l.id)
    .map((l) => ({
      id: String(l.id),
      name: l.name ? String(l.name) : String(l.id),
      features: Array.isArray(l.features) && l.features.length
        ? [...new Set(l.features.map(String))]
        : [...DEFAULT_FEATURES],
      // 主人强制并入：任何级别都含主人，主人不可被配置排除
      members: normalizeIds([...(Array.isArray(l.members) ? l.members : []), ...masterIds]),
      allow: (Array.isArray(l.allow) ? l.allow : []).map((i) => String(i)).filter((i) => i in IDENTITY_PROBE),
    }));
  return Object.freeze({ enable, levels: Object.freeze(levels), masterIds: Object.freeze(masterIds) });
}

/** 加载权限配置（用户文件带 mtime 缓存；默认模板每次重读，用户配置创建后自然切换） */
export function loadPermissions() {
  const masterIds = readMasterIds();
  try {
    const stat = fs.statSync(USER_FILE);
    if (snapshot && stat.mtimeMs === snapshotMtime) return snapshot;
    snapshot = compile(readText(USER_FILE), masterIds);
    snapshotMtime = stat.mtimeMs;
    return snapshot;
  } catch {
    try {
      const compiled = compile(readText(DEF_FILE), masterIds);
      snapshot = null; // 默认模板不参与 mtime 缓存
      return compiled;
    } catch {
      return disabledShape(masterIds);
    }
  }
}

/** 测试/热更用：丢弃缓存 */
export function resetPermissionCache() {
  snapshot = null;
  snapshotMtime = 0;
}

/**
 * 判定消息事件是否满足规则要求的功能域
 * @param e 消息事件（user_id/group_id/member 等）
 * @param feature 功能域标识（plugin rule 的 feature 字段）
 * @returns {boolean}
 */
export function hasFeature(e, feature) {
  const state = loadPermissions();
  const userId = String(e?.user_id ?? "");

  // 主人永远满足任何功能域（不可降级，先于一切判定）
  if (state.masterIds.includes(userId)) return true;

  // 未开启分级：非主人一律不满足（与既有 isMaster 行为一致）
  if (!state.enable) return false;

  for (const level of state.levels) {
    if (!level.features.includes(feature)) continue;
    if (level.members.includes(userId)) return true;
    // 群身份授权仅在群聊事件生效
    if (e?.isGroup && level.allow.some((key) => IDENTITY_PROBE[key](e))) return true;
  }
  return false;
}

/** 某用户拥有的级别 id 列表（面板展示与排错用） */
export function levelsOf(userId, e = null) {
  const state = loadPermissions();
  const uid = String(userId ?? "");
  const result = [];
  for (const level of state.levels) {
    if (level.members.includes(uid)) result.push(level.id);
    else if (e?.isGroup && level.allow.some((key) => IDENTITY_PROBE[key](e) ) && !result.includes(level.id)) result.push(level.id);
  }
  return result;
}

/**
 * 写入权限配置（整文件替换，持写入锁，写前校验 YAML 合法）
 * 主人强制并入每一级，写不出"主人被移除"的配置
 * @param doc 完整权限配置对象
 * @param meta 审计信息 { operator, reason }
 */
export function writePermissions(doc, meta = {}) {
  if (!doc || typeof doc !== "object") throw new Error("权限配置格式非法");
  const masterIds = readMasterIds();
  const levels = Array.isArray(doc.levels) ? doc.levels : [];
  for (const level of levels) {
    if (!level || typeof level !== "object" || !level.id) continue;
    level.members = normalizeIds([...(Array.isArray(level.members) ? level.members : []), ...masterIds]);
  }
  const out = YAML.stringify({ enable: doc.enable === true, levels }, { lineWidth: 120 });
  YAML.parse(out); // 合法性自检，不通过直接抛错不落盘

  const lock = acquireConfigLock(USER_FILE);
  try {
    fs.mkdirSync(path.dirname(USER_FILE), { recursive: true });
    // 写入前留存旧版本供回滚（首次写入无旧版本则跳过）
    const backup = backupCurrent(meta);
    const tmp = `${USER_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, out, "utf8");
    fs.renameSync(tmp, USER_FILE);
    resetPermissionCache();
    writeAudit(doc, meta, backup);
    return { file: USER_FILE, backup };
  } finally {
    lock.release();
  }
}

/** 留存当前权限配置为备份，返回备份文件名；无旧配置返回 null */
function backupCurrent(meta) {
  try {
    if (!fs.existsSync(USER_FILE)) return null;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const name = `${stamp}.yaml`;
    fs.copyFileSync(USER_FILE, path.join(BACKUP_DIR, name));
    // 备份只保留最近 20 份，防无限堆积
    const files = fs.readdirSync(BACKUP_DIR).sort();
    while (files.length > 20) {
      fs.rmSync(path.join(BACKUP_DIR, files.shift()), { force: true });
    }
    return name;
  } catch {
    return null;
  }
}

/** 备份列表（新→旧），供面板回滚选择 */
export function listBackups() {
  try {
    return fs.readdirSync(BACKUP_DIR).sort().reverse();
  } catch {
    return [];
  }
}

/**
 * 回滚到指定备份：把备份内容写回用户配置（同样持锁、校验、审计）
 * @param backupName 备份文件名（listBackups 产出）
 * @param meta 审计信息
 */
export function rollbackPermissions(backupName, meta = {}) {
  const name = String(backupName || "");
  // 只允许备份目录内的 .yaml 文件，防路径穿越
  if (!/^[\w.-]+\.yaml$/.test(name)) throw new Error("备份名不合法");
  const src = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(src)) throw new Error("备份不存在");
  const text = fs.readFileSync(src, "utf8");
  YAML.parse(text); // 合法性自检

  const lock = acquireConfigLock(USER_FILE);
  try {
    // 回滚前也留存当前版本，回滚本身可再回滚
    const backup = backupCurrent(meta);
    const tmp = `${USER_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, text, "utf8");
    fs.renameSync(tmp, USER_FILE);
    resetPermissionCache();
    writeAudit({ enable: false, levels: [], _rollback: name }, { ...meta, reason: `回滚到 ${name}` }, backup);
    return { file: USER_FILE, backup, rolledBackTo: name };
  } finally {
    lock.release();
  }
}

/** 级别变更审计：追加 JSON 行到面板审计日志（与面板 audit 同格式）；记录备份名供回滚追溯 */
function writeAudit(doc, meta = {}, backup = null) {
  try {
    fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true });
    const summary = (Array.isArray(doc.levels) ? doc.levels : [])
      .map((l) => `${l?.id || "?"}[${normalizeIds(l?.members).length}人${Array.isArray(l?.allow) && l.allow.length ? `+${l.allow.join("/")}` : ""}]`)
      .join(" ");
    const line = JSON.stringify({
      t: new Date().toISOString(),
      action: "permissions",
      target: doc._rollback ? "分级权限回滚" : `分级权限 ${doc.enable === true ? "开启" : "关闭"}`,
      result: `${doc._rollback ? `回滚到 ${doc._rollback}；` : ""}级别: ${summary || "无"}${meta.reason ? `；原因: ${meta.reason}` : ""}${backup ? `；旧版备份: ${backup}` : ""}`,
      operator: meta.operator ? String(meta.operator) : "",
      ip: "",
    });
    fs.appendFileSync(AUDIT_FILE, `${line}\n`);
  } catch {}
}
