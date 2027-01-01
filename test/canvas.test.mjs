import assert from "node:assert/strict"
import test from "node:test"
import canvas, { missingPackFromError } from "../lib/canvas.js"

test("init: 底座初始化幂等且可用（@napi-rs/canvas 预编译包在位）", async () => {
  const ok1 = await canvas.init()
  const ok2 = await canvas.init() // 二次调用走缓存
  assert.equal(ok1, true)
  assert.equal(ok2, true)
  assert.equal(canvas.available(), true)
})

test("registerBundledFonts: 本体自带字体注册为具名家族", () => {
  const pkg = canvas.raw()
  assert.ok(pkg, "raw() 应返回底层包")
  // 三个自带字体都应注册成功（文件在 resources/font/ 下）
  for (const family of ["HYWenHei", "tttgbnumber", "STZhongsong"]) {
    assert.equal(pkg.GlobalFonts.has(family), true, `字体家族 ${family} 应已注册`)
  }
})

test("registerFont: 缺失文件返回 false 不抛错", () => {
  assert.equal(canvas.registerFont("/nonexistent/font.ttf", "FakeFamily"), false)
})

test("defaultFontStack: 自带家族在前、系统候选居中、sans-serif 兜底", () => {
  const stack = canvas.defaultFontStack()
  assert.ok(stack.startsWith('"HYWenHei"'), `字体栈应以自带家族开头：${stack}`)
  assert.ok(stack.includes("tttgbnumber"))
  assert.ok(stack.includes("STZhongsong"))
  assert.ok(stack.includes("Microsoft YaHei"))
  assert.ok(stack.endsWith("sans-serif"), `字体栈应以 sans-serif 收尾：${stack}`)
  // 不应出现重复项
  const parts = stack.split(",").map((s) => s.trim())
  assert.equal(new Set(parts).size, parts.length, "字体栈不应有重复家族")
})

test("probeSystemFonts: 探测结果被缓存且为布尔", async () => {
  const first = await canvas.probeSystemFonts()
  const second = await canvas.probeSystemFonts() // 缓存命中
  assert.equal(typeof first, "boolean")
  assert.equal(first, second)
})

test("createCanvas: 画布绘制并编码 PNG", () => {
  const cv = canvas.createCanvas(32, 32)
  const ctx = cv.getContext("2d")
  ctx.fillStyle = "#ff0000"
  ctx.fillRect(0, 0, 32, 32)
  const png = cv.toBuffer("image/png")
  assert.ok(Buffer.isBuffer(png))
  assert.ok(png.length > 0)
  // PNG 文件魔数
  assert.equal(png.readUInt32BE(0), 0x89504e47)
})

test("createCanvas: 用注册字体绘制中文不抛错", () => {
  const cv = canvas.createCanvas(200, 50)
  const ctx = cv.getContext("2d")
  ctx.font = `20px "HYWenHei"`
  ctx.fillStyle = "#000"
  ctx.fillText("中文渲染测试", 10, 30)
  const png = cv.toBuffer("image/png")
  assert.ok(png.length > 0)
})

test("loadImage: 加载 PNG buffer 为 Image", async () => {
  // 先造一张最小 PNG
  const cv = canvas.createCanvas(4, 4)
  const ctx = cv.getContext("2d")
  ctx.fillStyle = "#00ff00"
  ctx.fillRect(0, 0, 4, 4)
  const buf = cv.toBuffer("image/png")
  const img = await canvas.loadImage(buf)
  assert.ok(img)
  assert.equal(img.width, 4)
  assert.equal(img.height, 4)
})

test("加载失败错误分类：缺依赖形态提取包名，非解析失败不误报缺少依赖", () => {
  // 主包缺失（ERR_MODULE_NOT_FOUND，部署机日志里的形态）
  const e1 = new Error("Cannot find package '@napi-rs/canvas' imported from /x/lib/canvas.js")
  e1.code = "ERR_MODULE_NOT_FOUND"
  e1.stack = `${e1.toString()}\n    at async loadCanvasPkg (file:///x/lib/canvas.js:69:16)`
  assert.equal(missingPackFromError(e1), "@napi-rs/canvas")
  // 平台预编译子包缺失：外层是 @napi-rs/canvas 的汇总错（无引号），真实说明符在 cause 链
  const cause = new Error("Cannot find module '@napi-rs/canvas-linux-x64-gnu'")
  cause.code = "MODULE_NOT_FOUND"
  cause.stack = `${cause.toString()}\n    at require (node:internal/modules/cjs/loader:1)`
  const e2 = new Error("Cannot find native binding. npm has a bug related to optional dependencies", { cause })
  e2.stack = `${e2.toString()}\n    at Object.<anonymous> (file:///x/node_modules/@napi-rs/canvas/js-binding.js:440:9)`
  assert.equal(missingPackFromError(e2), "@napi-rs/canvas-linux-x64-gnu")
  // 绑定损坏等无引号线索的失败：返回 null，调用方只留通用告警不报"缺少依赖"
  const e3 = new Error("Failed to load native binding")
  e3.stack = `${e3.toString()}\n    at Object.<anonymous> (file:///x/node_modules/@napi-rs/canvas/js-binding.js:428:9)`
  assert.equal(missingPackFromError(e3), null)
})

test("降级容错：available() 在底座就绪后为 true（加载失败路径由 loadCanvasPkg 内部兜底）", () => {
  // 本测试环境依赖在位，验证正常路径；降级路径（包缺失）由 loadCanvasPkg 的
  // try/catch 保证不抛错、init 返回 false——该分支在无预编译包的平台才会走到
  assert.equal(canvas.available(), true)
  assert.equal(typeof canvas.raw().createCanvas, "function")
})