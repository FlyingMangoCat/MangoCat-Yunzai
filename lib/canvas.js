/**
 * 轻量渲染底座（@napi-rs/canvas）
 *
 * 定位：图表/简单卡片/图像合成的毫秒级出图通道，与 puppeteer 重炮双轨并存——
 * 富 HTML 模板继续走 puppeteer，本通道服务不想让用户装 Chromium 的场景
 * （Termux 部署、抽卡概率曲线这类纯图形需求）。
 *
 * 字体策略（三级，全部现成资产，不新增字体文件）：
 * 1. 插件自带字体：插件自己调 registerFont 注册，授权插件自负
 * 2. 本体自带资源：resources/font/ 下的字体启动时主动注册为具名家族
 * 3. 系统字体回退：默认字体栈按 自带家族 → 系统常见中文字体 → sans-serif 排列
 *
 * 缺失告警：启动时探测一次系统 CJK 字体（Linux 走 fc-list，其他平台查常见字体名），
 * 一个都找不到就 logger.warn，不再静默豆腐。
 *
 * 依赖容错：@napi-rs/canvas 是原生预编译包，装不上（ exotic 平台无预编译）时
 * 本模块整体降级为 noop，启动不报错、puppeteer 主通道不受影响——增强而非依赖。
 */
import fs from "node:fs"
import path from "node:path"
import { execFile } from "node:child_process"

/** 本体 resources/font 下随仓库分发的字体：文件名 → 注册家族名 */
const BUNDLED_FONTS = [
  { file: "HYWenHei-55W.ttf", family: "HYWenHei" },
  { file: "tttgbnumber.ttf", family: "tttgbnumber" },
  { file: "华文中宋.TTF", family: "STZhongsong" },
]

/** 系统常见中文字体名（探测与回退链共用；按各平台命中率排序） */
const SYSTEM_CJK_CANDIDATES = [
  "Microsoft YaHei", // Windows
  "PingFang SC", // macOS
  "Noto Sans CJK SC", // 主流 Linux 发行版
  "WenQuanYi Micro Hei", // Debian/Ubuntu 官方镜像预装
  "SimHei", // Windows 自带/一键脚本 Termux 分支下载
  "sans-serif", // 最终兜底
]

let canvasPkg = null
let initDone = false
/** 启动探测结果缓存：{ checked, systemCjkFound, warned } */
const probeState = { checked: false, systemCjkFound: false, warned: false }

/** 本体 resources/font 目录（相对进程工作目录，与 Renderer 的 ./resources/ 惯例一致） */
function bundledFontDir() {
  return path.join(process.cwd(), "resources", "font")
}

function logWarn(msg, ...rest) {
  try {
    if (global.logger?.warn) global.logger.warn(msg, ...rest)
    else console.warn(msg, ...rest)
  } catch {}
}

function logInfo(msg) {
  try {
    if (global.logger?.mark) global.logger.mark(msg)
    else console.log(msg)
  } catch {}
}

/**
 * 从加载失败错误中提取缺失包名——与 loader.js packageTips 同款判定（取错误中
 * 首个引号包裹的说明符），额外走 cause 链：平台预编译子包缺失时外层是
 * @napi-rs/canvas 的汇总错（"Cannot find native binding..."，无引号），
 * 真实说明符在 cause 里。绑定损坏等其他加载失败无引号说明符，返回 null。
 * @param {Error} err
 * @returns {string|null} 包名；非解析失败为 null
 */
export function missingPackFromError(err) {
  let cur = err
  for (let i = 0; cur && i < 5; i++) {
    const m = String(cur.stack || cur.message || "").match(/'(.+?)'/g)
    if (m) return m[0].replace(/'/g, "")
    cur = cur.cause
  }
  return null
}

/**
 * 加载 @napi-rs/canvas；平台无预编译包时返回 null（整体降级，不抛错）
 */
async function loadCanvasPkg() {
  try {
    return await import("@napi-rs/canvas")
  } catch (err) {
    logWarn("[轻量渲染] @napi-rs/canvas 加载失败，轻量渲染通道不可用（puppeteer 主通道不受影响）", err?.message || err)
    const pack = missingPackFromError(err)
    if (pack) {
      logWarn(`[轻量渲染] 缺少依赖：${pack}`)
      logWarn("[轻量渲染] 请执行安装依赖命令：pnpm install，完成后重启云崽生效")
    }
    return null
  }
}

/**
 * 注册本体自带字体为具名家族（幂等；单文件缺失/损坏只跳过该文件）
 * 用自定义英文家族名，避免字体内部名乱码（雀魂插件同款坑位处理）
 * @returns {string[]} 实际注册成功的家族名
 */
export function registerBundledFonts() {
  if (!canvasPkg) return []
  const dir = bundledFontDir()
  const registered = []
  for (const { file, family } of BUNDLED_FONTS) {
    const full = path.join(dir, file)
    try {
      if (!fs.existsSync(full)) {
        logWarn(`[轻量渲染] 自带字体缺失：${file}，跳过注册`)
        continue
      }
      canvasPkg.GlobalFonts.registerFromPath(full, family)
      registered.push(family)
    } catch (err) {
      logWarn(`[轻量渲染] 自带字体注册失败：${file}`, err?.message || err)
    }
  }
  return registered
}

/**
 * 注册插件/调用方自带字体字体文件（幂等由调用方家族名保证；重复注册同家族名会覆盖）
 * @param {string} filePath TTF/OTF 字体文件绝对或相对路径
 * @param {string} family 注册家族名（建议英文，避免内部名乱码）
 * @returns {boolean} 是否注册成功
 */
export function registerFont(filePath, family) {
  if (!canvasPkg) return false
  try {
    if (!fs.existsSync(filePath)) {
      logWarn(`[轻量渲染] 字体文件不存在：${filePath}`)
      return false
    }
    canvasPkg.GlobalFonts.registerFromPath(filePath, family)
    return true
  } catch (err) {
    logWarn(`[轻量渲染] 字体注册失败：${filePath} → ${family}`, err?.message || err)
    return false
  }
}

/**
 * Linux 系用 fc-list 探测系统 CJK 字体；其他平台按已注册家族+常见字体名保守判定
 * 结果缓存，重复调用不再探测
 * @returns {Promise<boolean>} 是否找到系统 CJK 字体
 */
export async function probeSystemFonts() {
  if (probeState.checked) return probeState.systemCjkFound
  probeState.checked = true

  const platform = process.platform
  if (platform === "linux" || platform === "android") {
    probeState.systemCjkFound = await probeViaFcList()
  } else {
    // Windows/macOS/其他：系统必带中文字体（YaHei/PingFang），保守认为可用；
    // 真正注册情况以 GlobalFonts.has 为准，这里只做"系统层有没有"的粗探测
    probeState.systemCjkFound = true
  }

  if (!probeState.systemCjkFound && !probeState.warned) {
    probeState.warned = true
    logWarn(
      "[轻量渲染] 未探测到系统中文字体（fc-list 无 CJK 命中）：渲染中文可能乱码。" +
        "Linux 请安装中文字体包（Debian/Ubuntu: fonts-wqy-microhei；openSUSE: wqy-microhei；Arch: wqy-microhei），" +
        "或确认 resources/font/ 自带字体完整",
    )
  }
  return probeState.systemCjkFound
}

function probeViaFcList() {
  return new Promise((resolve) => {
    execFile(
      "fc-list",
      [],
      { timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          // fc-list 不存在或超时：无法探测，保守按"未找到"处理并告警（不误报正常）
          resolve(false)
          return
        }
        const hit = /SimHei|wqy|noto.*cjk|YaHei|PingFang|Microsoft YaHei/i.test(stdout || "")
        resolve(hit)
      },
    )
  })
}

/**
 * 默认中文字体栈（canvas ctx.font 与 HTML 模板共用同一回退逻辑）
 * 自带已注册家族排最前，系统候选随后，sans-serif 兜底
 * @returns {string} 如 "HYWenHei, Microsoft YaHei, PingFang SC, ..., sans-serif"
 */
export function defaultFontStack() {
  const families = []
  if (canvasPkg?.GlobalFonts) {
    for (const { family } of BUNDLED_FONTS) {
      try {
        if (canvasPkg.GlobalFonts.has(family)) families.push(`"${family}"`)
      } catch {}
    }
  }
  for (const name of SYSTEM_CJK_CANDIDATES) {
    if (name === "sans-serif") {
      families.push("sans-serif")
    } else if (!families.includes(`"${name}"`)) {
      families.push(`"${name}"`)
    }
  }
  return families.join(", ")
}

/**
 * 初始化渲染底座（启动流程调用一次；幂等）
 * 步骤：加载包 → 注册自带字体 → 探测系统字体（缺失告警）
 * @returns {Promise<boolean>} 轻量渲染通道是否可用
 */
export async function init() {
  if (initDone) return !!canvasPkg
  initDone = true
  canvasPkg = await loadCanvasPkg()
  if (!canvasPkg) return false
  const registered = registerBundledFonts()
  logInfo(`[轻量渲染] 底座就绪：自带字体注册 ${registered.length}/${BUNDLED_FONTS.length}，@napi-rs/canvas ${canvasPkg.version || ""}`.trim())
  await probeSystemFonts()
  return true
}

/** 轻量渲染通道是否可用（未初始化或加载失败为 false） */
export function available() {
  return !!canvasPkg
}

/**
 * 创建画布（透传 @napi-rs/canvas 的 createCanvas；通道不可用时抛错提示）
 * @param {number} width 宽（像素）
 * @param {number} height 高（像素）
 * @returns {import("@napi-rs/canvas").Canvas}
 */
export function createCanvas(width, height) {
  if (!canvasPkg) throw new Error("轻量渲染通道不可用：@napi-rs/canvas 未加载，请检查依赖安装或改用 puppeteer 渲染")
  return canvasPkg.createCanvas(width, height)
}

/**
 * 加载图片为 canvas Image（透传；支持 buffer/文件路径/URL 由调用方经 axios 等取 buffer 后传入）
 * @param {Buffer|ArrayBuffer|Uint8Array} data 图片二进制
 * @returns {Promise<import("@napi-rs/canvas").Image>}
 */
export async function loadImage(data) {
  if (!canvasPkg) throw new Error("轻量渲染通道不可用：@napi-rs/canvas 未加载")
  return canvasPkg.loadImage(data)
}

/** 底层包直出（需要 LoadImageOptions 等高级 API 时使用；不可用时为 null） */
export function raw() {
  return canvasPkg
}

export default {
  init,
  available,
  createCanvas,
  loadImage,
  registerFont,
  registerBundledFonts,
  probeSystemFonts,
  defaultFontStack,
  raw,
}