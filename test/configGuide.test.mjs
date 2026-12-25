import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

/**
 * 首启引导（lib/config/qq.js）关键行为回归
 *
 * 引导是交互式流程，整函数难以直接驱动；这里锁住两个此前无测试、
 * 且出过问题的关键行为：
 * 1. 主人 QQ 写入必须整块替换 masterQQ 段——模板里的占位条目（- 0）
 *    必须被清掉，否则占位号会残留成第二个"主人"
 * 2. 三种协议分支（icqq / WebSocket 外接 / QQ 官方机器人）收尾都必须
 *    提示管理面板入口，避免用户装完不知道面板怎么进
 */

const root = fileURLToPath(new URL("../", import.meta.url))
const source = fs.readFileSync(path.join(root, "lib/config/qq.js"), "utf8")

test("主人 QQ 写入用整块替换正则，模板占位条目不会残留", () => {
  // 源码必须使用整块替换（masterQQ: 后跟任意条目的连续块），而非只替换键名
  assert.match(
    source,
    /masterQQ:\\n\(\?:\\s\+-\\s\+\\S\+\\n\?\)\*\/g/,
    "masterQQ 写入应使用整块替换正则，防止占位条目残留",
  )

  // 用真实模板结构验证替换行为：占位 - 0 必须被清掉
  const template = [
    "# 主人QQ号：列表格式，一行一个（下方 0 为模板占位，不会生效；照此格式逐行填入真实QQ）",
    "masterQQ:",
    "  - 0",
    "",
    "# 禁用私聊功能 true：私聊只接受ck以及抽卡链接",
    "disablePrivate: false",
    "",
  ].join("\n")
  const out = template.replace(/masterQQ:\n(?:\s+-\s+\S+\n?)*/g, "masterQQ:\n  - 123456\n")
  assert.ok(!out.includes("- 0"), "占位条目 - 0 必须被清除")
  assert.ok(out.includes("- 123456"), "真实主人 QQ 必须写入")
  assert.ok(out.includes("disablePrivate: false"), "其他配置段不受影响")
  // 多占位条目也要整块清掉
  const multi = template.replace("  - 0\n", "  - 0\n  - 114514\n")
  const out2 = multi.replace(/masterQQ:\n(?:\s+-\s+\S+\n?)*/g, "masterQQ:\n  - 123456\n")
  assert.ok(!out2.includes("114514"), "多余占位条目也必须被清除")
})

test("三种协议分支收尾都提示管理面板入口", () => {
  // logPanelHint 必须定义，且被三个分支的 return 前各调用一次
  assert.match(source, /function logPanelHint\(\)/, "logPanelHint 必须定义")
  const calls = source.match(/logPanelHint\(\)/g) || []
  assert.ok(calls.length >= 3, `三个协议分支都应收尾提示面板，实际调用 ${calls.length} 次`)

  // 面板提示必须含端口与云服务器指引（用户核心痛点：不知道面板怎么进）
  assert.match(source, /管理面板/, "面板提示须含「管理面板」字样")
  assert.match(source, /localhost/, "面板提示须含本机访问地址")
  assert.match(source, /安全组|公网 IP|公网IP/, "面板提示须含云服务器访问指引")
})

test("主人 QQ 输入带格式校验，防引导阶段填错号", () => {
  // masterQQ 提问项必须有 validate（QQ 号纯数字校验），而非裸输入
  const masterBlock = source.slice(
    source.indexOf('name: "masterQQ"') - 400,
    source.indexOf('name: "masterQQ"') + 200,
  )
  assert.match(masterBlock, /validate/, "masterQQ 输入项应带 validate 校验")
  assert.ok(masterBlock.includes("[1-9][0-9]{4,14}"), "masterQQ 校验应为 QQ 号格式（纯数字）")
})
