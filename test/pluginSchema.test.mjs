import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * 插件级配置语义描述（config/schema.yaml）回归
 *
 * 验证插件放自己的 config/schema.yaml 能被面板读取合并成中文标题+控件，
 * 以及描述文件缺失/非法时回落原推断不阻断。
 *
 * 夹具说明：configStore/configSchema 的 PLUGIN_DIR 在模块加载时按 cwd 解析
 * （生产环境 cwd 即仓库根）。夹具把临时目录复制成完整仓库布局（含 lib/），
 * 使 cwd 与模块位置一致，按生产语义验证，不依赖测试特调。
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const storeUrl = new URL("../lib/panel/configStore.js", import.meta.url).href;

/** 把仓库根复制进临时目录（lib/ 与 config/，排除 plugins/node_modules/temp/.git） */
function makeRepoCopy(dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const item of ["lib", "config"]) {
    fs.cpSync(path.join(root, item), path.join(dest, item), { recursive: true });
  }
  // 本体 _schema.yaml 随 config/ 复制而来；插件目录夹具自建
}

function inRepo(body) {
  fs.mkdirSync(path.join(root, "temp"), { recursive: true });
  const cwd = fs.mkdtempSync(path.join(root, "temp", "plugschema-"));
  makeRepoCopy(cwd);
  const prelude = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import * as store from ${JSON.stringify(storeUrl)};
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

test("插件 config/schema.yaml 被读取合并成中文标题+控件", () =>
  inRepo(`
  // 造插件：默认配置 + 语义描述 + package.json（来源发现需要）
  write("plugins/demo/config/default_config/demo.yaml", "enable: false\\ntimeout: 30\\nmode: auto\\n");
  write("plugins/demo/config/schema.yaml", [
    "demo.yaml:",
    "  enable:",
    "    title: 功能开关",
    "    type: switch",
    "  timeout:",
    "    title: 超时时间",
    "    type: number",
    "    unit: 秒",
    "    min: 0",
    "    max: 3600",
    "  mode:",
    "    title: 运行模式",
    "    type: enum",
    "    options:",
    "      - { value: auto, label: \\"auto：自动\\" }",
    "      - { value: manual, label: \\"manual：手动\\" }",
  ].join("\\n"));
  write("plugins/demo/package.json", JSON.stringify({ description: "demo plugin" }));

  const r = store.readYamlSource("plugin:demo", "demo.yaml");
  const byKey = Object.fromEntries(r.fields.map((f) => [f.key, f]));

  // 开关：中文标题 + switch 控件
  assert.equal(byKey.enable.label, "功能开关");
  assert.equal(byKey.enable.type, "switch");
  // 数值：中文标题 + number + 单位 + 范围
  assert.equal(byKey.timeout.label, "超时时间");
  assert.equal(byKey.timeout.type, "number");
  assert.equal(byKey.timeout.unit, "秒");
  assert.equal(byKey.timeout.min, 0);
  assert.equal(byKey.timeout.max, 3600);
  // 枚举：声明 options 后归一为 select，选项带含义
  assert.equal(byKey.mode.label, "运行模式");
  assert.equal(byKey.mode.type, "select");
  assert.equal(byKey.mode.options.length, 2);
  assert.equal(byKey.mode.options[0].label, "auto：自动");
`));

test("插件描述文件缺失时回落原类型推断，不阻断读取", () =>
  inRepo(`
  write("plugins/demo/config/default_config/demo.yaml", "enable: false\\ncount: 5\\n");
  write("plugins/demo/package.json", JSON.stringify({ description: "demo" }));
  // 不放 schema.yaml

  const r = store.readYamlSource("plugin:demo", "demo.yaml");
  const byKey = Object.fromEntries(r.fields.map((f) => [f.key, f]));
  // 无描述：标签回落英文键名，类型按值推断
  assert.equal(byKey.enable.label, "enable");
  assert.equal(byKey.enable.type, "switch");
  assert.equal(byKey.count.label, "count");
  assert.equal(byKey.count.type, "number");
`));

test("插件描述文件非法 YAML 时回落推断，不抛错", () =>
  inRepo(`
  write("plugins/demo/config/default_config/demo.yaml", "enable: false\\n");
  write("plugins/demo/config/schema.yaml", "broken: [\\nunterminated");
  write("plugins/demo/package.json", JSON.stringify({ description: "demo" }));

  // 非法描述不阻断读取，回落原推断
  const r = store.readYamlSource("plugin:demo", "demo.yaml");
  const byKey = Object.fromEntries(r.fields.map((f) => [f.key, f]));
  assert.equal(byKey.enable.label, "enable");
  assert.equal(byKey.enable.type, "switch");
`));

test("插件名路径穿越被拒绝", () =>
  inRepo(`
  write("plugins/demo/config/default_config/demo.yaml", "a: 1\\n");
  write("plugins/demo/package.json", JSON.stringify({ description: "demo" }));
  // 构造一个恶意来源 id（含路径穿越），fileInfo 应拒绝
  assert.throws(() => store.readYamlSource("plugin:../../etc", "demo.yaml"), /未知配置来源|不合法/);
`));
