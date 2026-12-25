import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * #设置 群内配置指令回归
 *
 * settingsItems.js 是纯逻辑（配置项定义 + 类型转换 + 读写），走子进程真实
 * configStore 验证；settings.js 的指令路由与敏感拦截走源码静态断言
 * （指令交互依赖完整 Bot 运行时，不适合在单测里驱动）。
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const itemsUrl = new URL("../plugins/other/settingsItems.js", import.meta.url).href;
const settingsSrc = fs.readFileSync(path.join(root, "plugins/other/settings.js"), "utf8");

/** 在临时目录里跑一段引用真实 settingsItems 的脚本 */
function inTmp(body) {
  fs.mkdirSync(path.join(root, "temp"), { recursive: true });
  const cwd = fs.mkdtempSync(path.join(root, "temp", "settings-"));
  const prelude = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import * as items from ${JSON.stringify(itemsUrl)};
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

test("配置项清单：命令名唯一、敏感项已标记、分组合法", () =>
  inTmp(`
  const all = items.buildItems();
  const cmds = all.map(i => i.cmd);
  assert.equal(new Set(cmds).size, cmds.length, "命令名必须唯一");

  // 敏感项必须带 sensitive 标记（密码/主人QQ 绝不能群内操作）
  const pwd = all.find(i => i.cmd === "密码");
  assert.equal(pwd.sensitive, true, "QQ 密码必须是敏感项");
  const master = all.find(i => i.cmd === "主人");
  assert.equal(master.sensitive, true, "主人QQ 必须是敏感项");

  // 不存在任何"设置主人"类可写敏感项入口（主人只能面板/文件改）
  const writableSensitive = all.filter(i => i.sensitive && i.type === "switch");
  assert.equal(writableSensitive.length, 0, "敏感项不得是可直接切换的开关");

  // 每项都有合法 type 与分组
  const validTypes = ["switch", "number", "text", "list", "enum"];
  const validGroups = ["基础", "登录", "群组", "更新", "安全"];
  for (const i of all) {
    assert.ok(validTypes.includes(i.type), i.cmd + " 类型非法: " + i.type);
    assert.ok(validGroups.includes(i.group), i.cmd + " 分组非法: " + i.group);
    assert.ok(Array.isArray(i.path) && i.path.length, i.cmd + " 缺少键路径");
  }
`));

test("类型转换：开关/数值/枚举/列表/文本各按规则转换与拦截", () =>
  inTmp(`
  // 开关
  const sw = { type: "switch" };
  assert.equal(items.coerceForTest(sw, "开"), true);
  assert.equal(items.coerceForTest(sw, "关闭"), false);
  assert.equal(items.coerceForTest(sw, "on"), true);
  assert.throws(() => items.coerceForTest(sw, "也许"), /开 或 关/);

  // 数值：带单位与范围
  const num = { type: "number", unit: "秒", min: 0, max: 86400 };
  assert.equal(items.coerceForTest(num, "3600"), 3600);
  assert.throws(() => items.coerceForTest(num, "abc"), /数字/);
  assert.throws(() => items.coerceForTest(num, "-5"), /不能小于 0/);
  assert.throws(() => items.coerceForTest(num, "99999"), /不能大于 86400/);

  // 枚举：数字值保持数字类型，可填序号或值
  const enumNum = { type: "enum", options: ["1", "2", "5"], optionLabels: { 1: "安卓", 2: "iPad", 5: "iPad默认" } };
  assert.equal(items.coerceForTest(enumNum, "5"), 5, "数字枚举写入应为数字");
  assert.equal(items.coerceForTest(enumNum, "2"), 2);
  assert.throws(() => items.coerceForTest(enumNum, "9"), /可选值/);

  // 列表：逗号/空格/换行分隔
  const list = { type: "list" };
  assert.deepEqual(items.coerceForTest(list, "111,222 333"), ["111", "222", "333"]);

  // 文本：空内容拦截
  assert.throws(() => items.coerceForTest({ type: "text" }, "  "), /不能为空/);
  assert.equal(items.coerceForTest({ type: "text" }, "hello"), "hello");
`));

test("读写回环：写进配置文件的值能被读回（经真实 configStore）", () =>
  inTmp(`
  // 造一个最小 bot.yaml（含 updating 嵌套段）
  write("config/default_config/bot.yaml", "log_level: info\\nonline_msg: true\\nupdating:\\n  lockAutoResolve: true\\n  installDeps: true\\n");

  const logItem = { cmd: "日志", file: "bot.yaml", path: ["log_level"], type: "enum", options: ["info", "warn"], optionLabels: { info: "常规", warn: "警告" } };
  const lockItem = { cmd: "锁文件", file: "bot.yaml", path: ["updating", "lockAutoResolve"], type: "switch" };
  const msgItem = { cmd: "上线推送", file: "bot.yaml", path: ["online_msg"], type: "switch" };

  // 读默认值
  assert.equal(items.readValue(logItem), "info");
  assert.equal(items.readValue(lockItem), true);

  // 写枚举（数字枚举除外，这里是字符串枚举）
  let ret = items.writeValue(logItem, "warn");
  assert.equal(ret.ok, true, JSON.stringify(ret));
  assert.equal(items.readValue(logItem), "warn");

  // 写开关
  ret = items.writeValue(msgItem, "关");
  assert.equal(ret.ok, true);
  assert.equal(items.readValue(msgItem), false);

  // 写嵌套段开关
  ret = items.writeValue(lockItem, false);
  assert.equal(ret.ok, true);
  assert.equal(items.readValue(lockItem), false);

  // 写回的值保留在文件里且 YAML 合法
  const text = fs.readFileSync("config/config/bot.yaml", "utf8");
  assert.match(text, /log_level: warn/);
  assert.match(text, /online_msg: false/);
`));

test("toText：各类型转成可读文字", () =>
  inTmp(`
  assert.equal(items.toText({ type: "switch" }, true), "开");
  assert.equal(items.toText({ type: "switch" }, false), "关");
  assert.equal(items.toText({ type: "number", unit: "秒" }, 86400), "86400秒");
  assert.equal(items.toText({ type: "list" }, ["a", "b"]), "a、b");
  assert.equal(items.toText({ type: "enum", optionLabels: { 5: "iPad" } }, "5"), "5（iPad）");
  assert.equal(items.toText({ type: "text" }, undefined), "（未设置）");
`));

test("settings.js 指令路由：读走功能域、写与权限管理限定主人、无设置主人入口、敏感项拒绝", () => {
  // 规则分两路：读操作（菜单/查看）走 config.read 功能域，写操作与权限管理走 master
  const masterRules = settingsSrc.match(/permission:\s*"master"/g) || [];
  const featureRules = settingsSrc.match(/feature:\s*"config\.(read|write)"/g) || [];
  const regs = settingsSrc.match(/reg:\s*"\^#设置/g) || [];
  assert.ok(masterRules.length >= 2, `面板提示/权限管理应限定 master，实际 ${masterRules.length} 处`);
  assert.ok(featureRules.length >= 4, `读写应走功能域分级，实际 ${featureRules.length} 处`);
  assert.ok(regs.length >= 5, "应包含菜单/面板/查看/切换/设值/权限规则");

  // 不存在"设置主人"类指令入口（主人变更只走面板/文件）
  assert.ok(!/#设置主人/.test(settingsSrc), "不得提供 #设置主人 指令");
  assert.ok(!/masterQQ.*write|write.*masterQQ/.test(settingsSrc), "不得在指令层直接写 masterQQ");

  // 敏感项拦截方法存在且被查看/切换/设值调用
  assert.match(settingsSrc, /replySensitive/, "应有敏感项拦截");
  const guardCalls = settingsSrc.match(/return this\.replySensitive\(item\)/g) || [];
  assert.ok(guardCalls.length >= 3, `查看/切换/设值都应拦截敏感项，实际 ${guardCalls.length} 处`);
});

test("开关卡片渲染：模板与样式文件存在且状态色块约定一致", () => {
  const tpl = path.join(root, "plugins/other/resources/settings/switch.html");
  const css = path.join(root, "plugins/other/resources/settings/switch.css");
  assert.ok(fs.existsSync(tpl), "开关卡片模板必须存在");
  assert.ok(fs.existsSync(css), "开关卡片样式必须存在");

  const html = fs.readFileSync(tpl, "utf8");
  assert.match(html, /\{\{extend defaultLayout\}\}/, "模板须继承通用布局");
  assert.match(html, /\{\{@status\}\}/, "模板须渲染开关状态");

  // 状态色块 class 约定与 liulian 一致（cfg-status / status-off）
  assert.match(fs.readFileSync(path.join(root, "plugins/other/settingsRender.js"), "utf8"), /cfg-status/, "状态块须用 cfg-status class");
  assert.match(fs.readFileSync(css, "utf8"), /\.cfg-status\.status-off/, "样式须含关闭态 status-off");
});
