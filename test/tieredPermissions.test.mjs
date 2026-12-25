import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

/**
 * 分级权限回归
 *
 * 核心验证安全底线：默认关闭时行为与"只有主人能操作"完全一致、
 * 主人不可被配置降级、群身份默认不授权、级别变更全量审计。
 * 走子进程真实模块验证（权限判定依赖文件系统与 cfg 快照）。
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const permUrl = new URL("../lib/config/tieredPermissions.js", import.meta.url).href;

function inTmp(body) {
  fs.mkdirSync(path.join(root, "temp"), { recursive: true });
  const cwd = fs.mkdtempSync(path.join(root, "temp", "tiered-"));
  const prelude = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import YAML from "yaml";
    import * as perm from ${JSON.stringify(permUrl)};
    const write = (file, text) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
  `;
  try {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", prelude + body], {
      cwd,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

test("默认关闭：无配置时非主人一律不满足任何功能域，主人全满足", () =>
  inTmp(`
  // 无任何 permissions.yaml（用户与默认都缺）→ 安全形态
  perm.resetPermissionCache();
  global.cfg = { masterQQ: ["10001"] };

  const master = { user_id: "10001", isGroup: false };
  const stranger = { user_id: "20002", isGroup: true, member: { is_owner: true, is_admin: true } };
  const groupAdmin = { user_id: "30003", isGroup: true, member: { is_admin: true } };

  // 主人满足任何功能域
  assert.equal(perm.hasFeature(master, "config.write"), true);
  assert.equal(perm.hasFeature(master, "plugin.install"), true);
  // 非主人（哪怕是群主+管理员）一律不满足——默认关闭的核心底线
  assert.equal(perm.hasFeature(stranger, "config.write"), false);
  assert.equal(perm.hasFeature(groupAdmin, "group.manage"), false);
`));

test("主人不可降级：配置里把主人排除也无效，主人永远满足", () =>
  inTmp(`
  write("config/config/other.yaml", "masterQQ:\\n  - \\"10001\\"\\n");
  // 级别里故意不写主人、甚至只写别人
  write("config/config/permissions.yaml", [
    "enable: true",
    "levels:",
    "  - id: level1",
    "    members:",
    "      - \\"20002\\"",
  ].join("\\n"));
  perm.resetPermissionCache();
  global.cfg = { masterQQ: ["10001"] };

  // 主人虽不在 level1.members 里，仍满足任何功能域（强制并入机制）
  assert.equal(perm.hasFeature({ user_id: "10001" }, "config.write"), true);
  // 被授权的非主人满足其级别功能域
  assert.equal(perm.hasFeature({ user_id: "20002" }, "config.write"), true);
  // 未授权者不满足
  assert.equal(perm.hasFeature({ user_id: "30003" }, "config.write"), false);
`));

test("群身份授权仅在开启分级且级别显式 allow 时生效", () =>
  inTmp(`
  write("config/config/other.yaml", "masterQQ:\\n  - \\"10001\\"\\n");

  // 级别未声明 allow：群主/管理员不因此获得权限
  write("config/config/permissions.yaml", [
    "enable: true",
    "levels:",
    "  - id: level1",
    "    members: []",
  ].join("\\n"));
  perm.resetPermissionCache();
  global.cfg = { masterQQ: ["10001"] };
  const owner = { user_id: "40004", isGroup: true, member: { is_owner: true } };
  assert.equal(perm.hasFeature(owner, "group.manage"), false, "未声明 allow 时群主不授权");

  // 级别声明 allow: [owner] 后群主才获得该级别功能域
  write("config/config/permissions.yaml", [
    "enable: true",
    "levels:",
    "  - id: level1",
    "    members: []",
    "    allow: [owner]",
  ].join("\\n"));
  perm.resetPermissionCache();
  assert.equal(perm.hasFeature(owner, "group.manage"), true, "声明 allow:[owner] 后群主授权");
  // admin 关键词对群主也生效（群主含管理员属性）
  const admin = { user_id: "50005", isGroup: true, member: { is_admin: true } };
  assert.equal(perm.hasFeature(admin, "group.manage"), false, "allow:[owner] 不含 admin 时普通管理员不授权");
`));

test("功能域粒度：级别只授权部分功能域，未授权功能域不满足", () =>
  inTmp(`
  write("config/config/other.yaml", "masterQQ:\\n  - \\"10001\\"\\n");
  write("config/config/permissions.yaml", [
    "enable: true",
    "levels:",
    "  - id: level1",
    "    features: [config.read, log.read]",
    "    members:",
    "      - \\"20002\\"",
  ].join("\\n"));
  perm.resetPermissionCache();
  global.cfg = { masterQQ: ["10001"] };

  const user = { user_id: "20002" };
  assert.equal(perm.hasFeature(user, "config.read"), true);
  assert.equal(perm.hasFeature(user, "log.read"), true);
  // 未授权的功能域不满足
  assert.equal(perm.hasFeature(user, "config.write"), false);
  assert.equal(perm.hasFeature(user, "plugin.install"), false);
`));

test("writePermissions：主人强制并入、写锁、YAML 合法性、审计落盘", () =>
  inTmp(`
  write("config/config/other.yaml", "masterQQ:\\n  - \\"10001\\"\\n");
  global.cfg = { masterQQ: ["10001"] };

  // 写入时故意不把主人放进 members，写后应被强制并入
  perm.writePermissions({
    enable: true,
    levels: [{ id: "level1", name: "一级", members: ["20002"], features: ["config.read"] }],
  }, { operator: "10001", reason: "测试" });

  const text = fs.readFileSync("config/config/permissions.yaml", "utf8");
  const doc = YAML.parse(text);
  assert.equal(doc.enable, true);
  assert.ok(doc.levels[0].members.includes("10001"), "主人应被强制并入级别成员");
  assert.ok(doc.levels[0].members.includes("20002"));

  // 审计落盘
  assert.ok(fs.existsSync("data/panel/audit.log"), "级别变更应写审计日志");
  const audit = fs.readFileSync("data/panel/audit.log", "utf8");
  assert.match(audit, /"action":"permissions"/);
  assert.match(audit, /测试/, "审计应含原因");

  // 非法配置拒绝写入
  assert.throws(() => perm.writePermissions(null), /格式非法/);
`));

test("writePermissions 备份旧版本，rollbackPermissions 可回滚且回滚本身可再回滚", () =>
  inTmp(`
  write("config/config/other.yaml", "masterQQ:\\n  - \\"10001\\"\\n");
  global.cfg = { masterQQ: ["10001"] };

  // 第一次写入：无旧版本，backup 为 null
  const first = perm.writePermissions({ enable: true, levels: [{ id: "level1", members: ["20002"] }] });
  assert.equal(first.backup, null, "首次写入无旧版本可备份");

  // 第二次写入：旧版本被备份
  const second = perm.writePermissions({ enable: true, levels: [{ id: "level1", members: ["20002", "30003"] }] });
  assert.ok(second.backup, "第二次写入应备份旧版本");
  assert.ok(fs.existsSync("data/panel_backup/permissions/" + second.backup), "备份文件应落盘");

  // 备份列表含刚生成的备份
  const backups = perm.listBackups();
  assert.ok(backups.includes(second.backup), "备份列表应含新备份");

  // 回滚到第一次写入前的状态（此时只有 first 的内容）
  // 注意：second 写入时备份的是 first 的内容，回滚到 second.backup 即回到 first
  const rolled = perm.rollbackPermissions(second.backup, { operator: "10001" });
  assert.equal(rolled.rolledBackTo, second.backup);
  const text = fs.readFileSync("config/config/permissions.yaml", "utf8");
  const doc = YAML.parse(text);
  assert.deepEqual(doc.levels[0].members.sort(), ["10001", "20002"], "回滚后应恢复 first 的成员（含强制并入的主人）");

  // 回滚本身也留存了当前版本（second 的内容），可再回滚
  assert.ok(rolled.backup, "回滚前应留存当前版本");
  const backups2 = perm.listBackups();
  assert.ok(backups2.includes(rolled.backup), "回滚留存的版本应在备份列表");

  // 非法备份名拒绝（防路径穿越）
  assert.throws(() => perm.rollbackPermissions("../../etc/passwd"), /备份名不合法/);
  assert.throws(() => perm.rollbackPermissions("nonexistent.yaml"), /备份不存在/);
`));

test("levelsOf：返回用户拥有的级别列表", () =>
  inTmp(`
  write("config/config/other.yaml", "masterQQ:\\n  - \\"10001\\"\\n");
  write("config/config/permissions.yaml", [
    "enable: true",
    "levels:",
    "  - id: level1",
    "    members:",
    "      - \\"20002\\"",
    "  - id: level2",
    "    members:",
    "      - \\"20002\\"",
  ].join("\\n"));
  perm.resetPermissionCache();
  global.cfg = { masterQQ: ["10001"] };

  const levels = perm.levelsOf("20002");
  assert.deepEqual(levels.sort(), ["level1", "level2"]);
  // 主人不在任何级别 members 里但被强制并入，levelsOf 应含全部级别
  assert.deepEqual(perm.levelsOf("10001").sort(), ["level1", "level2"]);
`));
