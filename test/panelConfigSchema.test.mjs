import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import YAML from "yaml"

/**
 * 配置语义描述（schema）回归
 *
 * 两层验证：
 * 1. 仓库内真实 _schema.yaml 的静态校验——语法合法、引用的配置文件真实存在、
 *    登记的键路径在默认配置里真实存在、枚举选项值类型与默认值一致（防手滑写错键名/值类型）
 * 2. lib/panel/configSchema.js 纯函数行为——合并增强、缺文件降级、分组递归、选项归一化
 */

const root = fileURLToPath(new URL("../", import.meta.url))
const schemaPath = path.join(root, "config/default_config/_schema.yaml")
const defaultDir = path.join(root, "config/default_config")
const schemaUrl = pathToFileURL(path.join(root, "lib/panel/configSchema.js")).href

const parse = (text) => YAML.parse(text)

test("仓库内 _schema.yaml 语法合法且为对象结构", () => {
  const text = fs.readFileSync(schemaPath, "utf8")
  const doc = parse(text)
  assert.ok(doc && typeof doc === "object" && !Array.isArray(doc), "_schema.yaml 顶层必须是映射")
  for (const [file, entries] of Object.entries(doc)) {
    assert.ok(file.endsWith(".yaml") || file.endsWith(".yml"), `文件名必须以 .yaml 结尾：${file}`)
    assert.ok(entries && typeof entries === "object", `${file} 下必须是键路径映射`)
  }
})

test("分级权限风险声明三处同文存在（配置注释/schema hint/面板页）", () => {
  // 配置注释：permissions.yaml 头部必须含风险声明关键词
  const permText = fs.readFileSync(path.join(defaultDir, "permissions.yaml"), "utf8")
  assert.ok(permText.includes("后果由主人自负"), "permissions.yaml 注释须含风险声明")
  assert.ok(permText.includes("别图省事全开"), "permissions.yaml 注释须含'别图省事全开'")

  // schema hint：_schema.yaml 的 permissions.yaml enable 项 hint 必须含风险声明
  const schema = parse(fs.readFileSync(schemaPath, "utf8"))
  const hint = schema?.["permissions.yaml"]?.enable?.hint || ""
  assert.ok(hint.includes("后果主人自负"), "_schema.yaml permissions enable hint 须含风险声明")

  // 面板页：renderPermissions 页头必须含风险声明文案
  const appJs = fs.readFileSync(path.join(root, "lib/panel/public/app.js"), "utf8")
  assert.ok(appJs.includes("下放有风险"), "面板分级权限页须含风险声明")
  assert.ok(appJs.includes("后果主人自负"), "面板分级权限页风险声明须与配置/schema 同文")
})

test("登记的配置文件与键路径在默认配置中真实存在", () => {
  const doc = parse(fs.readFileSync(schemaPath, "utf8"))
  for (const [file, entries] of Object.entries(doc)) {
    const target = path.join(defaultDir, file)
    assert.ok(fs.existsSync(target), `_schema.yaml 登记的配置文件不存在：${file}`)
    const cfg = parse(fs.readFileSync(target, "utf8")) || {}
    for (const keyPath of Object.keys(entries)) {
      // 分组标题条目（只有 title 无 type/options）允许指向嵌套父节点；叶子条目必须真实存在
      const value = keyPath.split(".").reduce((node, key) => (node == null ? undefined : node[key]), cfg)
      assert.ok(value !== undefined, `${file} 登记的键路径在默认配置中不存在：${keyPath}`)
    }
  }
})

test("枚举选项值与默认值类型一致，且选项非空不重复", () => {
  const doc = parse(fs.readFileSync(schemaPath, "utf8"))
  for (const [file, entries] of Object.entries(doc)) {
    const cfg = parse(fs.readFileSync(path.join(defaultDir, file), "utf8")) || {}
    for (const [keyPath, desc] of Object.entries(entries)) {
      if (!desc || typeof desc !== "object") continue
      assert.ok(desc.title, `${file}:${keyPath} 缺少 title`)
      if (!Array.isArray(desc.options)) continue
      assert.ok(desc.options.length > 0, `${file}:${keyPath} options 为空`)
      const seen = new Set()
      for (const opt of desc.options) {
        assert.ok("value" in opt, `${file}:${keyPath} 选项缺少 value`)
        const value = String(opt.value)
        assert.ok(!seen.has(value), `${file}:${keyPath} 选项值重复：${value}`)
        seen.add(value)
      }
      const current = keyPath.split(".").reduce((node, key) => (node == null ? undefined : node[key]), cfg)
      if (current !== undefined && current !== null && !Array.isArray(current)) {
        assert.ok(seen.has(String(current)), `${file}:${keyPath} 默认值 ${current} 不在选项列表中`)
      }
    }
  }
})

test("configSchema 合并增强字段并保留原推断值", async (t) => {
  const { applySchema, resetSchemaCache } = await import(new URL(schemaUrl))
  resetSchemaCache()
  const fields = [
    { type: "number", key: "online_msg_exp", path: ["online_msg_exp"], label: "online_msg_exp", value: 86400 },
    { type: "text", key: "unknown_key", path: ["unknown_key"], label: "unknown_key", value: "x" },
    {
      type: "group",
      key: "updating",
      path: ["updating"],
      label: "updating",
      children: [
        { type: "switch", key: "lockAutoResolve", path: ["updating", "lockAutoResolve"], label: "lockAutoResolve", value: true },
      ],
    },
  ]
  const desc = {
    "online_msg_exp": { title: "上线推送冷却", type: "number", unit: "秒", min: 0, max: 86400, hint: "一天一次" },
    "updating": { title: "更新器行为" },
    "updating.lockAutoResolve": { title: "锁文件冲突自动处理", type: "switch" },
  }
  const out = applySchema(fields, desc)

  assert.equal(out[0].label, "上线推送冷却")
  assert.equal(out[0].unit, "秒")
  assert.equal(out[0].min, 0)
  assert.equal(out[0].max, 86400)
  assert.equal(out[0].hint, "一天一次")
  assert.equal(out[0].value, 86400, "原值必须保留")
  assert.equal(out[1].label, "unknown_key", "未登记字段保持原样")

  assert.equal(out[2].label, "更新器行为", "分组标题应被替换")
  assert.equal(out[2].children[0].label, "锁文件冲突自动处理", "分组子字段标题应被替换")
  assert.equal(out[2].children[0].value, true, "分组子字段原值保留")
})

test("configSchema 声明 options 时强制升级为下拉并归一化选项", async () => {
  const { applySchema, resetSchemaCache } = await import(new URL(schemaUrl))
  resetSchemaCache()
  const fields = [{ type: "number", key: "platform", path: ["platform"], label: "platform", value: 5 }]
  const out = applySchema(fields, {
    platform: {
      title: "登录协议",
      options: [{ value: 1, label: "安卓" }, { value: 5, label: "iPad" }],
    },
  })
  assert.equal(out[0].type, "select", "有 options 必须升级为 select")
  assert.deepEqual(out[0].options, [
    { value: "1", label: "安卓" },
    { value: "5", label: "iPad" },
  ], "选项值应归一化为字符串")
  assert.equal(out[0].value, 5)
})

test("configSchema 缺描述/空描述时原样返回字段树", async () => {
  const { applySchema, resetSchemaCache } = await import(new URL(schemaUrl))
  resetSchemaCache()
  const fields = [{ type: "text", key: "a", path: ["a"], label: "a", value: "1" }]
  assert.equal(applySchema(fields, {}), fields, "空描述直接返回原数组")
  assert.equal(applySchema(fields, null), fields, "null 描述直接返回原数组")
  assert.equal(applySchema(fields, undefined), fields)
})

test("configStore 读取本体配置时真正合并 schema 描述", () => {
  // 集成验证：走 configStore.readYamlSource 全链路，确认语义描述落到返回字段上
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import * as store from ${JSON.stringify(pathToFileURL(path.join(root, "lib/panel/configStore.js")).href)}
    const result = store.readYamlSource("yunzai", "bot.yaml")
    const byKey = Object.fromEntries(result.fields.map(f => [f.path.join("."), f]))

    // 枚举字段：中文标题 + 下拉控件 + 选项含义
    const log = byKey["log_level"]
    if (log.label !== "日志等级" || log.type !== "select" || !log.options?.length) {
      console.error("log_level schema not applied"); process.exit(1)
    }
    // 开关字段：中文标题
    const resend = byKey["resend"]
    if (resend.label !== "分片发送" || resend.type !== "switch") {
      console.error("resend schema not applied"); process.exit(1)
    }
    // 数值字段：单位与建议范围
    const exp = byKey["online_msg_exp"]
    if (exp.label !== "上线推送冷却" || exp.unit !== "秒") {
      console.error("online_msg_exp schema not applied"); process.exit(1)
    }
    // 分组嵌套字段：子字段标题被替换
    const updating = byKey["updating"]
    const lock = updating?.children?.find(c => c.path.join(".") === "updating.lockAutoResolve")
    if (!lock || lock.label !== "锁文件冲突自动处理") {
      console.error("updating.lockAutoResolve schema not applied"); process.exit(1)
    }
    // 敏感字段：other.yaml 的 masterQQ 标记敏感
    const other = store.readYamlSource("yunzai", "other.yaml")
    const master = other.fields.find(f => f.path.join(".") === "masterQQ")
    if (!master || !master.sensitive || master.label !== "主人 QQ 号") {
      console.error("other.yaml masterQQ schema not applied"); process.exit(1)
    }
    // _schema.yaml 自身不出现在可编辑配置来源里
    const sources = store.sources()
    const yunzai = sources.find(s => s.id === "yunzai")
    if (yunzai.files.some(f => f.key === "_schema.yaml")) {
      console.error("_schema.yaml should not be an editable source"); process.exit(1)
    }
    console.log("OK")
  `], { cwd: root, encoding: "utf8", timeout: 30000 })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /OK/)
})

test("仓库 _schema.yaml 可被 configSchema 正常加载（文件路径与结构兼容）", () => {
  // 在仓库根目录下加载真实描述文件，验证 SCHEMA_FILE 相对路径与编译逻辑
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { loadSchema, schemaForFile } from ${JSON.stringify(schemaUrl)}
    const all = loadSchema()
    if (!all) { console.error("loadSchema returned null"); process.exit(1) }
    const bot = schemaForFile("bot.yaml")
    if (!bot || !bot["online_msg_exp"] || bot["online_msg_exp"].unit !== "秒") {
      console.error("bot.yaml schema mismatch"); process.exit(1)
    }
    const qq = schemaForFile("qq.yaml")
    if (!qq["platform"] || !Array.isArray(qq["platform"].options) || qq["platform"].options.length !== 6) {
      console.error("qq.yaml platform options mismatch"); process.exit(1)
    }
    if (schemaForFile("nonexistent.yaml") && Object.keys(schemaForFile("nonexistent.yaml")).length) {
      console.error("unregistered file should be empty"); process.exit(1)
    }
    console.log("OK")
  `], { cwd: root, encoding: "utf8", timeout: 30000 })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /OK/)
})
