import "./config/init.js"
import "./config/fsGuard.js"
import "./config/cmdGuard.js"
import "./config/integrityCheck.js"
import cfg from "./config/config.js"
import PluginsLoader from "./plugins/loader.js"
import ListenerLoader from "./listener/loader.js"
import { EventEmitter } from "events"
import util from "./util.js"
import express from "express"
import compression from "compression"
import http from "node:http"
import { WebSocketServer } from "ws"
import fs from "node:fs/promises"
import fetch from "node-fetch"
import { ulid } from "ulid"
import { createClient } from "icqq"
import fsSync from "node:fs"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import renderer from "./renderer/loader.js"
import canvasRenderer from "./canvas.js"
import { installSensitiveOps } from "./security/sensitiveOps.js"
import panelRouter from "./panel/index.js"

/** 保留原始 ID，只在可无损往返时补充另一种类型的键 */
function getIdKeys(id) {
  if (typeof id === "number" && Number.isSafeInteger(id)) return [id, String(id)]
  if (typeof id === "string") {
    const number = Number(id)
    if (Number.isSafeInteger(number) && String(number) === id) return [id, number]
  }
  return [id]
}

const findMapKey = (map, keys) => keys.find(key => map?.has(key))

function redactUrl(raw) {
  try {
    const url = new URL(String(raw || ""), "http://local")
    for (const key of ["token", "access_token", "authorization", "password"]) url.searchParams.delete(key)
    return `${url.pathname}${url.search}`
  } catch {
    return String(raw || "").replace(/([?&](?:token|access_token|authorization|password)=)[^&]*/gi, "$1[redacted]")
  }
}

/** 文件 URL 签名密钥：进程内随机生成，重启轮换，不落盘、不入配置 */
const fileSignKey = randomBytes(32)

/** 对文件名生成 HMAC 签名，/File 路由据此拒绝非本进程签发的下载地址 */
function fileSign(name) {
  return createHmac("sha256", fileSignKey).update(String(name)).digest("base64url")
}

function redactLog(value, depth = 0) {
  if (depth > 3 || value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map((i) => redactLog(i, depth + 1))
  const out = {}
  for (const [key, val] of Object.entries(value)) {
    out[key] = /pass|token|auth|cookie|secret|api.?key/i.test(key)
      ? "[redacted]"
      : redactLog(val, depth + 1)
  }
  return out
}

// 模块加载即挂载，先于任何插件的自建 HTTP 服务
installSensitiveOps()

export default class Yunzai extends EventEmitter {
  stat = { start_time: Date.now() / 1000, online: 0 }
  bot = this
  bots = {}
  /** 全部在线账号（唯一真源） */
  uins = []

  /** 首选账号（单值）；消息上下文请优先使用 e.self_id */
  get uin() {
    return this.uins[0] ?? ""
  }
  adapter = []

  express = Object.assign(express(), { skip_auth: ["/panel", "/File"], quiet: ["/panel"] })
    .use(this.serverFileSign.bind(this))
    .use(this.serverAuth.bind(this))
    .use(compression())
    .use("/status", this.serverStatus.bind(this))
    .use(express.urlencoded({ extended: false }))
    .use(express.json())
    .use(express.raw())
    .use(express.text())
    .use("/panel", panelRouter)
    .use(this.serverHandle.bind(this))
    .use("/exit", this.serverExit.bind(this))
    .use("/File", this.fileSend.bind(this))

  server = http
    .createServer(this.express)
    .on("error", err => {
      if (typeof this[`server${err.code}`] === "function") return this[`server${err.code}`](err)
      util.makeLog("error", err, "Server")
    })
    .on("upgrade", this.wsConnect.bind(this))

  wss = new WebSocketServer({ noServer: true })
  wsf = Object.create(null)
  fs = Object.create(null)

  constructor() {
    super()
  }

  /** /File 专用验签：只接受本进程签发的带签名 URL；过期/超次数文件仍由 fileSend 按原逻辑回落占位图 */
  serverFileSign(req, res, next) {
    if (!req.path.startsWith("/File/")) return next()

    let name = ""
    try {
      name = decodeURIComponent(req.path.replace(/^\/File\//, ""))
    } catch {
      return res.sendStatus(403)
    }
    const sign = String(req.query.sign || "")
    let ok = false
    try {
      ok = timingSafeEqual(Buffer.from(fileSign(name)), Buffer.from(sign))
    } catch {}
    if (!ok) {
      util.makeLog("warn", ["文件验签失败", redactUrl(req.originalUrl)], `${req.ip}`)
      return res.sendStatus(403)
    }
    return next()
  }

  serverAuth(req) {
    if (this.stat.online !== 2) return this.once("online", this.serverAuth.bind(this, req))

    req.rid ??= `${req.ip}:${req.socket.remotePort}`
    req.sid ??= `${req.protocol}://${req.hostname}:${req.socket.localPort}${redactUrl(req.originalUrl)}`
    if (!cfg.server.auth || !Object.keys(cfg.server.auth).length) return req.next?.()

    for (const i of req.app?.skip_auth || []) if (req.originalUrl.startsWith(i)) return req.next()

    for (const i in cfg.server.auth) {
      if (
        req.headers[i.toLowerCase()] === cfg.server.auth[i] ||
        req.query[i] === cfg.server.auth[i]
      )
        continue
      req.res?.sendStatus(401)

      const msg = { headers: redactLog(req.headers) }
      if (Object.keys(req.query).length) msg.query = redactLog(req.query)
      util.makeLog(
        "error",
        ["HTTP", req.method, "请求", i, "鉴权失败", msg],
        `${req.sid} <≠ ${req.rid}`,
        true,
      )
      return false
    }
    req.next?.()
  }

  serverStatus(req) {
    // 诊断报告剔除环境变量：env 可能含 token/密钥/连接串，/status 对外不能带
    const report = process.report.getReport()
    delete report.environmentVariables
    req.res.type("json")
    req.res.send(
      JSON.stringify(report).replace(
        /(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)/g,
        "[IPv4]",
      ),
    )
  }

  serverHandle(req) {
    let quiet = false
    for (const i of req.app.quiet)
      if (req.originalUrl.startsWith(i)) {
        quiet = true
        break
      }

    const msg = { headers: redactLog(req.headers) }
    for (const i of ["query", "body"]) if (req[i] && Object.keys(req[i]).length) msg[i] = redactLog(req[i])
    util.makeLog(
      quiet ? "debug" : "mark",
      ["HTTP", req.method, "请求", msg],
      `${req.sid} <= ${req.rid}`,
      true,
    )
    req.next()
  }

  async serverExit(req) {
    if (req.ip !== "::1" && req.ip !== "::ffff:127.0.0.1") return
    this.exit(1)
  }

  wsConnect(req, socket, head) {
    if (this.stat.online !== 2)
      return this.once("online", this.wsConnect.bind(this, req, socket, head))

    req.rid = `${req.socket.remoteAddress}:${req.socket.remotePort}-${req.headers["sec-websocket-key"]}`
    const wsHost = req.headers["x-forwarded-host"] || req.headers.host || `${req.socket.localAddress}:${req.socket.localPort}`
    let wsUrl
    try {
      wsUrl = new URL(req.url || "/", `ws://${wsHost}`)
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n")
      return socket.destroy()
    }
    req.query = Object.fromEntries(wsUrl.searchParams.entries())
    // 日志里不落完整 token；路由只取 pathname，不能把 ?token=... 当成处理器名
    const safeQuery = new URLSearchParams(wsUrl.searchParams)
    for (const key of ["token", "access_token", "authorization"]) safeQuery.delete(key)
    req.sid = `ws://${wsHost}${wsUrl.pathname}${safeQuery.toString() ? `?${safeQuery}` : ""}`
    if (this.serverAuth(req) === false) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n")
      return socket.destroy()
    }

    const msg = { headers: redactLog(req.headers) }
    if (Object.keys(req.query).length) msg.query = redactLog(req.query)

    const path = wsUrl.pathname.split("/")[1]
    if (!(path in this.wsf)) {
      util.makeLog(
        "error",
        ["WebSocket 处理器", path, "不存在", msg],
        `${req.sid} <≠> ${req.rid}`,
        true,
      )
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n")
      return socket.destroy()
    }

    this.wss.handleUpgrade(req, socket, head, conn => {
      util.makeLog("mark", ["建立连接", msg], `${req.sid} <=> ${req.rid}`, true)
      conn.on("error", (...args) => util.makeLog("error", args, `${req.sid} <=> ${req.rid}`, true))
      conn.on("close", () => util.makeLog("mark", "断开连接", `${req.sid} <≠> ${req.rid}`, true))
      conn.on("message", msg =>
        util.makeLog("debug", ["消息", util.String(msg)], `${req.sid} <= ${req.rid}`, true),
      )
      conn.sendMsg = msg => {
        if (!Buffer.isBuffer(msg)) msg = util.String(msg)
        util.makeLog("debug", ["消息", msg], `${req.sid} => ${req.rid}`, true)
        return conn.send(msg)
      }
      for (const i of this.wsf[path]) i(conn, req, socket, head)
    })
  }

  async serverEADDRINUSE(err, https) {
    util.makeLog(
      "error",
      ["监听端口", https ? cfg.server.https.port : cfg.server.port, "错误", err],
      "Server",
    )
    if (https) return
    try {
      await fetch(`http://localhost:${cfg.server.port}/exit`, {
        headers: cfg.server.auth || undefined,
      })
    } catch {}
    this.server_listen_time = (this.server_listen_time || 0) + 1
    await util.sleep(this.server_listen_time * 1000)
    this.server.listen(cfg.server.port)
  }

  serverError(err, req, res, next) {
    util.makeLog("error", ["HTTP", req.method, "请求错误", err], `${req.sid} <≠ ${req.rid}`, true)
    return res.end()
  }

  async serverLoad(https) {
    const server = https ? "httpsServer" : "server"
    this[server].listen(https ? cfg.server.https.port : cfg.server.port)
    try {
      await util.promiseEvent(this[server], "listening", https && "error")
    } catch (err) {
      return
    }
    const { address, port } = this[server].address()
    util.makeLog(
      "mark",
      [
        `启动 HTTP${https ? "S" : ""} 服务器`,
        logger.green(`http${https ? "s" : ""}://[${address}]:${port}`),
      ],
      "Server",
    )
    this.url = (https && cfg.server.https.url) || cfg.server.url
    for (const name of [404, "timeout"])
      this.fileToUrl(`resources/http/File/${name}.jpg`, { name, time: false, times: false })
  }

  async httpsLoad() {
    try {
      this.httpsServer = (await import("node:https"))
        .createServer(
          {
            key: await fs.readFile(cfg.server.https.key),
            cert: await fs.readFile(cfg.server.https.cert),
          },
          this.express,
        )
        .on("error", err => {
          if (typeof this[`server${err.code}`] === "function")
            return this[`server${err.code}`](err, true)
          util.makeLog("error", err, "Server")
        })
        .on("upgrade", this.wsConnect.bind(this))
      return this.serverLoad(true)
    } catch (err) {
      util.makeLog("error", ["创建 HTTPS 服务器错误", err], "Server")
    }
  }

  async run() {
    if (this.stat.online !== 0) return
    this.stat.online = 1
    /** 创建 Bot Proxy，使 Bot.xxx 访问走 this.bots → this → util 的优先级 */
    global.Bot = new Proxy(this, {
      get: (target, prop) => {
        // _events 直接走 target，EventEmitter 内部用私有字段操作它
        if (prop === "_events") return target._events
        // EventEmitter 核心方法绑定到 target，避免 Proxy 导致内部 Symbol/私有字段访问异常
        if (typeof target[prop] === "function" && (prop === "on" || prop === "once" || prop === "emit" || prop === "addListener" || prop === "removeListener" || prop === "removeAllListeners" || prop === "off" || prop === "listeners" || prop === "rawListeners" || prop === "listenerCount" || prop === "eventNames")) {
          return target[prop].bind(target)
        }
        const value = this.bots[prop] ?? target[prop] ?? util[prop]
        if (value !== undefined) return value
        for (const i of target.uins)
          if (this.bots[i]?.[prop] !== undefined) {
            util.makeLog("trace", `因不存在 Bot.${prop} 而重定向到 Bot.${i}.${prop}`)
            if (typeof this.bots[i][prop]?.bind === "function") return this.bots[i][prop].bind(this.bots[i])
            return this.bots[i][prop]
          }
        util.makeLog("trace", `不存在 Bot.${prop}`)
      },
      set: (target, prop, value) => {
        this.bots[prop] = value
        return true
      },
    })
    await this.serverLoad()
    if (cfg.server.https?.key && cfg.server.https.cert) await this.httpsLoad()
    // 轻量渲染底座初始化：注册自带字体+探测系统字体（缺失告警），失败不阻断启动
    await canvasRenderer.init().catch((err) => util.makeLog("error", "轻量渲染底座初始化失败", "Canvas", err))
    await PluginsLoader.load()
    await ListenerLoader.load()

    // 初始化 icqq 配置：首次启动时根据 qq.yaml 是否配置了 QQ 号自动设置
    this.initIcqqConfig()

    // 根据 icqq 配置决定是否自动登录
    const icqqCfg = cfg.getConfig("icqq")
    if (icqqCfg?.autoLogin) {
      await this.startIcqq()
    }

    this.stat.online = 2
    this.express.use(req => req.res.redirect(cfg.server.redirect)).use(this.serverError.bind(this))
    util.makeLog(
      "info",
      `连接地址：${logger.blue(`${(this.url || cfg.server.url || "http://localhost").replace(/^http/, "ws")}/`)}${logger.cyan(`[${Object.keys(this.wsf)}]`)}`,
      "WebSocket",
    )
    this.emit("online", this)
  }

  /** 初始化 icqq 配置：首次启动时根据 qq.yaml 自动设置 */
  initIcqqConfig() {
    const icqqCfg = cfg.getConfig("icqq")
    // 如果 icqq 配置已启用过，跳过首次检测
    if (icqqCfg?.enable !== undefined) return
    // 首次启动：检测 qq.yaml 是否配置了 QQ 号
    const yaml = cfg.getConfig("qq")
    const enable = !!yaml?.qq
    const path = "config/config/icqq.yaml"
    const content = fsSync.readFileSync(path, "utf8")
    fsSync.writeFileSync(
      path,
      content
        .replace(/^enable:.*/m, `enable: ${enable}`)
        .replace(/^autoLogin:.*/m, `autoLogin: ${enable}`),
      "utf8",
    )
    // 清空缓存，下次读取时重新加载
    const key = "config.icqq"
    delete cfg.config[key]
    util.makeLog("info", `icqq 配置已初始化：enable=${enable} autoLogin=${enable}`, "ICQQ")
  }

  /** 启动icqq登录 */
  async startIcqq() {
    if (this.icqqClient) {
      util.makeLog("info", "icqq 已登录，无需重复启动", "ICQQ")
      return
    }
    if (!cfg.qq) {
      util.makeLog("warn", "请先在 config/config/qq.yaml 中配置QQ号", "ICQQ")
      return
    }

    util.makeLog("info", "正在启动 icqq 登录...", "ICQQ")

    const client = createClient(cfg.bot)
    this.icqqClient = client

    // 桥接 icqq 事件到 Bot
    client.on("system.login.qrcode", event => {
      this.emit("system.login.qrcode", event)
    })
    client.on("system.login.slider", event => {
      this.emit("system.login.slider", event)
    })
    client.on("system.login.device", event => {
      this.emit("system.login.device", event)
    })
    client.on("system.login.error", event => {
      this.emit("system.login.error", event)
    })

    // 登录成功后注册到 Bot
    client.on("system.online", () => {
      const uin = client.uin
      client.adapter = { id: "ICQQ", name: "icqq" }
      this.bots[uin] = client
      if (!this.uins.includes(uin)) this.uins.push(uin)
      util.makeLog("mark", `icqq(${uin}) 已登录`, "ICQQ")
      this.emit(`connect.${uin}`, { self_id: uin })
    })

    // 离线/错误事件
    client.on("system.offline", () => {
      util.makeLog("warn", "icqq 已离线", "ICQQ")
    })

    client.on("message", event => {
      event.bot = client
      // 黑名单群消息直接掐断：不进入事件分发，插件拿不到任何消息，普通群不受影响
      if (event.group_id && !cfg.checkGroup(event.group_id)) {
        util.makeLog("debug", ["黑名单群消息，已在入口拦截", event.group_id], event.self_id)
        return
      }
      this.emit("message", event)
    })

    await client.login(cfg.qq, cfg.pwd)
  }

  /** 关闭icqq登录 */
  async stopIcqq() {
    if (!this.icqqClient) {
      util.makeLog("info", "icqq 未运行", "ICQQ")
      return
    }
    const uin = this.icqqClient.uin
    this.icqqClient.emit("system.offline")
    this.icqqClient.disconnect?.()
    this.icqqClient = null
    if (uin) {
      delete this.bots[uin]
      const idx = this.uins.indexOf(uin)
      if (idx !== -1) this.uins.splice(idx, 1)
    }
    // 更新配置文件
    this.setIcqqConfig(false, false)
    util.makeLog("mark", "icqq 已关闭", "ICQQ")
  }

  /** 更新 icqq 配置文件 */
  setIcqqConfig(enable, autoLogin) {
    const path = "config/config/icqq.yaml"
    const content = fsSync.readFileSync(path, "utf8")
    fsSync.writeFileSync(
      path,
      content
        .replace(/^enable:.*/m, `enable: ${enable}`)
        .replace(/^autoLogin:.*/m, `autoLogin: ${autoLogin}`),
      "utf8",
    )
    // 清空缓存，下次读取时重新加载
    delete cfg.config["config.icqq"]
  }

  async fileToUrl(file, opts = {}) {
    const {
      name,
      time = cfg.bot.file_to_url_time * 60000,
      times = cfg.bot.file_to_url_times,
    } = opts

    file =
      (typeof file === "object" && !Buffer.isBuffer(file) && { ...file }) ||
      (await util.fileType({ file, name }, { http: true }))
    if (!Buffer.isBuffer(file.buffer)) return file.buffer
    file.name = file.name ? encodeURIComponent(file.name) : ulid()

    if (typeof times === "number") file.times = times
    this.fs[file.name] = file
    if (time) setTimeout(() => (this.fs[file.name] = this.fs.timeout), time)

    const url = new URL(`File/${encodeURIComponent(file.name)}`, this.url)
    url.searchParams.set("sign", fileSign(file.name))
    return url
  }

  fileSend(req) {
    const url = req.path.replace(/^\//, "")
    let file = this.fs[url] || this.fs[404]

    if (typeof file.times === "number") {
      if (file.times > 0) file.times--
      else file = this.fs.timeout
    }

    if (file.type?.mime) req.res.setHeader("Content-Type", file.type.mime)

    util.makeLog(
      "mark",
      `发送文件：${file.name}(${file.url} ${(file.buffer.length / 1024).toFixed(2)}KB)`,
      `${req.sid} => ${req.rid}`,
      true,
    )
    req.res.send(file.buffer)
  }

  prepareEvent(data) {
    if (!this.bots[data.self_id]) return
    if (!data.bot)
      Object.defineProperty(data, "bot", {
        value: this.bots[data.self_id],
        writable: true,
      })

    if (data.user_id) {
      if (!data.friend)
        Object.defineProperty(data, "friend", {
          value: data.bot.pickFriend(data.user_id),
          writable: true,
        })
      data.sender ||= { user_id: data.user_id }
      data.sender.nickname ||= data.friend.name || data.friend.nickname
    }

    if (data.group_id) {
      if (!data.group)
        Object.defineProperty(data, "group", {
          value: data.bot.pickGroup(data.group_id),
          writable: true,
        })
      data.group_name ||= data.group.name || data.group.group_name
    }

    if (data.group && data.user_id) {
      if (!data.member)
        Object.defineProperty(data, "member", {
          value: data.group.pickMember(data.user_id),
          writable: true,
        })
      data.sender.nickname ||= data.member.name || data.member.nickname
      data.sender.card ||= data.member.card
    }

    if (data.bot.adapter?.id) data.adapter_id = data.bot.adapter.id
    if (data.bot.adapter?.name) data.adapter_name = data.bot.adapter.name

    /** 保留账号实例后，补齐原先由全局 Bot 提供的通用转发助手 */
    if (data.bot && data.bot !== this && data.bot !== global.Bot) {
      data.bot.makeForwardMsg ??= this.makeForwardMsg.bind(this)
      data.bot.makeForwardArray ??= this.makeForwardArray.bind(this)
      data.bot.sendForwardMsg ??= this.sendForwardMsg.bind(this)
    }

    for (const i of [data.friend, data.group, data.member]) {
      if (typeof i !== "object") continue
      i.sendFile ??= (file, name) => i.sendMsg({ type: "file", file, name })
      i.makeForwardMsg ??= this.makeForwardMsg
      i.sendForwardMsg ??= msg => this.sendForwardMsg(msg => i.sendMsg(msg), msg)
      i.getInfo ??= () => i.info || i
    }

    if (!data.reply) {
      const target = data.group?.sendMsg ? data.group : data.friend
      if (target?.sendMsg) {
        data.reply = (msg, quote) => {
          if (quote && data.message_id != null && msg) {
            if (Array.isArray(msg)) msg = [{ type: "reply", id: data.message_id }, ...msg]
            else msg = [{ type: "reply", id: data.message_id }, msg]
          }
          return target.sendMsg(msg)
        }
      }
    }
  }

  em(name = "", data = {}) {
    // 黑名单群消息直接掐断：不进入事件分发，插件拿不到任何消息
    // 仅拦截黑名单群，普通群不受影响（cfg.checkGroup 白名单优先、黑名单其次）
    if (name.startsWith("message") && data.group_id && !cfg.checkGroup(data.group_id)) {
      util.makeLog("debug", ["黑名单群消息，已在入口拦截", data.group_id], data.self_id)
      return false
    }
    if (name.startsWith("message")) {
      console.log("DEBUG em:", name, data.raw_message)
    }
    this.prepareEvent(data)
    while (true) {
      this.emit(name, data)
      const i = name.lastIndexOf(".")
      if (i === -1) break
      name = name.slice(0, i)
    }
  }

  getFriendArray() {
    const array = []
    for (const bot_id of this.uins)
      for (const [id, i] of this.bots[bot_id].fl || []) array.push({ ...i, bot_id })
    return array
  }

  getFriendList() {
    const array = []
    for (const bot_id of this.uins) array.push(...(this.bots[bot_id].fl?.keys() || []))
    return array
  }

  getFriendMap() {
    const map = new Map()
    for (const bot_id of this.uins)
      for (const [id, i] of this.bots[bot_id].fl || []) map.set(id, { ...i, bot_id })
    return map
  }
  get fl() {
    return this.getFriendMap()
  }

  getGroupArray() {
    const array = []
    for (const bot_id of this.uins)
      for (const [id, i] of this.bots[bot_id].gl || []) array.push({ ...i, bot_id })
    return array
  }

  getGroupList() {
    const array = []
    for (const bot_id of this.uins) array.push(...(this.bots[bot_id].gl?.keys() || []))
    return array
  }

  getGroupMap() {
    const map = new Map()
    for (const bot_id of this.uins)
      for (const [id, i] of this.bots[bot_id].gl || []) map.set(id, { ...i, bot_id })
    return map
  }
  get gl() {
    return this.getGroupMap()
  }
  get gml() {
    const map = new Map()
    for (const bot_id of this.uins)
      for (const [id, i] of this.bots[bot_id].gml || [])
        map.set(id, Object.assign(new Map(i), { bot_id }))
    return map
  }

  pickFriend(user_id, strict) {
    const keys = getIdKeys(user_id)
    const preferred = this.bots[this.uin]
    const preferredId = findMapKey(preferred?.fl, keys)
    if (preferredId !== undefined) return preferred.pickFriend(preferredId)

    let found
    for (const bot_id of this.uins) {
      if (bot_id === this.uin) continue
      if (this.bots[bot_id]?.fl?.has(user_id)) found = { bot_id, id: user_id }
    }
    if (!found) {
      const alternate = keys.filter(key => key !== user_id)
      for (const bot_id of this.uins) {
        if (bot_id === this.uin) continue
        const id = findMapKey(this.bots[bot_id]?.fl, alternate)
        if (id !== undefined) found = { bot_id, id }
      }
    }
    if (!found) {
      for (const bot_id of this.uins)
        for (const members of this.bots[bot_id]?.gml?.values() || []) {
          const id = findMapKey(members, keys)
          if (id !== undefined) found = { bot_id, id }
        }
    }
    if (found) return this.bots[found.bot_id].pickFriend(found.id)
    if (strict) return false
    if (!preferred) return
    util.makeLog("debug", ["因不存在用户", user_id, "而使用首选账号Bot", this.uin])
    return preferred.pickFriend(user_id)
  }
  get pickUser() {
    return this.pickFriend
  }

  pickGroup(group_id, strict) {
    const keys = getIdKeys(group_id)
    const preferred = this.bots[this.uin]
    const preferredId = findMapKey(preferred?.gl, keys)
    if (preferredId !== undefined) return preferred.pickGroup(preferredId)

    let found
    for (const bot_id of this.uins) {
      if (bot_id === this.uin) continue
      if (this.bots[bot_id]?.gl?.has(group_id)) found = { bot_id, id: group_id }
    }
    if (!found) {
      const alternate = keys.filter(key => key !== group_id)
      for (const bot_id of this.uins) {
        if (bot_id === this.uin) continue
        const id = findMapKey(this.bots[bot_id]?.gl, alternate)
        if (id !== undefined) found = { bot_id, id }
      }
    }
    if (found) return this.bots[found.bot_id].pickGroup(found.id)
    if (strict) return false
    if (!preferred) return
    util.makeLog("debug", ["因不存在群", group_id, "而使用首选账号Bot", this.uin])
    return preferred.pickGroup(group_id)
  }

  pickMember(group_id, user_id) {
    return this.pickGroup(group_id).pickMember(user_id)
  }

  sendFriendMsg(bot_id, user_id, ...args) {
    try {
      if (!bot_id) return this.pickFriend(user_id).sendMsg(...args)

      // uins 存的是字符串 self_id，插件可能传数字 bot_id，须按字符串比对
      if (this.uins.some((u) => String(u) === String(bot_id)) && this.bots[bot_id])
        return this.bots[bot_id].pickFriend(user_id).sendMsg(...args)

      if (!args.length && this.pickFriend(bot_id, true))
        return this.pickFriend(bot_id).sendMsg(user_id)

      const { promise, resolve, reject } = Promise.withResolvers()
      const listener = data => {
        resolve(data.bot.pickFriend(user_id).sendMsg(...args))
        clearTimeout(timeout)
      }
      const timeout = setTimeout(() => {
        reject(Object.assign(Error("等待 Bot 上线超时"), { bot_id, user_id, args }))
        this.off(`connect.${bot_id}`, listener)
      }, 300000)
      this.once(`connect.${bot_id}`, listener)
      return promise
    } catch (err) {
      util.makeLog("error", ["发送好友消息错误", args, err], `${bot_id} => ${user_id}`, true)
    }
  }

  sendGroupMsg(bot_id, group_id, ...args) {
    try {
      // 兼容旧调用：sendGroupMsg(群号, 消息内容)，此时 bot_id 为群号
      if (!args.length && this.pickGroup(bot_id, true)) {
        // 主动发送出口统一校验黑白名单，防止插件绕过消息入口的黑名单检查
        if (!cfg.checkGroup(bot_id)) {
          util.makeLog("warn", ["黑名单群，拒绝发送", bot_id], `${bot_id} => ${group_id}`, true)
          return false
        }
        return this.pickGroup(bot_id).sendMsg(group_id)
      }

      // 主动发送出口统一校验黑白名单，防止插件绕过消息入口的黑名单检查
      if (!cfg.checkGroup(group_id)) {
        util.makeLog("warn", ["黑名单群，拒绝发送", group_id], `${bot_id} => ${group_id}`, true)
        return false
      }

      if (!bot_id) return this.pickGroup(group_id).sendMsg(...args)

      // uins 存的是字符串 self_id，插件可能传数字 bot_id，须按字符串比对
      if (this.uins.some((u) => String(u) === String(bot_id)) && this.bots[bot_id])
        return this.bots[bot_id].pickGroup(group_id).sendMsg(...args)

      const { promise, resolve, reject } = Promise.withResolvers()
      const listener = data => {
        resolve(data.bot.pickGroup(group_id).sendMsg(...args))
        clearTimeout(timeout)
      }
      const timeout = setTimeout(() => {
        reject(Object.assign(Error("等待 Bot 上线超时"), { bot_id, group_id, args }))
        this.off(`connect.${bot_id}`, listener)
      }, 300000)
      this.once(`connect.${bot_id}`, listener)
      return promise
    } catch (err) {
      util.makeLog("error", ["发送群消息错误", args, err], `${bot_id} => ${group_id}`, true)
    }
  }

  getTextMsg(fnc = () => true) {
    if (typeof fnc !== "function") {
      const { self_id, user_id } = fnc
      fnc = data => data.self_id == self_id && data.user_id == user_id
    }

    const { promise, resolve } = Promise.withResolvers()
    const listener = data => {
      try {
        if (!fnc(data)) return

        let msg = ""
        for (const i of data.message) if (i.type === "text" && i.text) msg += i.text.trim()
        if (!msg) return

        resolve(msg)
        this.off("message", listener)
      } catch (err) {
        util.makeLog("error", err, data.self_id)
      }
    }
    this.on("message", listener)
    return promise
  }

  getMasterMsg() {
    return this.getTextMsg(data => cfg.isMasterFor(data.self_id, data.user_id))
  }

  async sendMasterMsg(msg, bot_array = Object.keys(cfg.master || {}), sleep = 5000) {
    const ret = {}
    await Promise.allSettled(
      (Array.isArray(bot_array) ? bot_array : [bot_array]).map(async bot_id => {
        ret[bot_id] = {}
        for (const user_id of cfg.master[bot_id] || []) {
          ret[bot_id][user_id] = this.sendFriendMsg(bot_id, user_id, msg)
          if (sleep) await util.sleep(sleep, ret[bot_id][user_id])
        }
      }),
    )
    return ret
  }

  makeForwardMsg(msg) {
    return { type: "node", data: msg }
  }

  makeForwardArray(msg = [], node = {}) {
    const forward = []
    for (const message of Array.isArray(msg) ? msg : [msg]) forward.push({ ...node, message })
    return this.makeForwardMsg(forward)
  }

  async sendForwardMsg(send, msg) {
    const messages = []
    for (const { message } of Array.isArray(msg) ? msg : [msg]) messages.push(await send(message))
    return messages
  }

  async redisExit() {
    if (!(typeof redis === "object" && redis.process)) return false
    const p = redis.process
    delete redis.process
    await util.sleep(
      5000,
      redis.save().catch(() => {}),
    )
    return p.kill()
  }

  /** 重启在途锁：redisExit 最多等 5 秒，窗口内重复触发会并发 spawn 多个新进程互相抢端口/redis */
  restarting = false

  /**
   * 退出前关闭渲染后端浏览器（如 puppeteer Chromium）。
   * Chromium 是独立子进程，父进程 process.exit 不会带走它：泄漏后既堆积进程，
   * 又锁住 data/puppeteer profile，导致下次启动失败、触发数据保护告警
   */
  async stopRenderers() {
    for (const r of renderer.renderers.values()) {
      if (r.browser?.close && r.stop) {
        // 先摘掉 browser 引用再 close：disconnected 事件触发时机不定，
        // 若 close 完成后才异步触发，restart 守卫看 browser 已空才不会重新拉起浏览器变僵尸
        const browser = r.browser
        r.browser = false
        try {
          await r.stop(browser)
        } catch (err) {
          this.makeLog("debug", `关闭渲染后端 ${r.id} 浏览器失败(忽略)：${err?.message}`)
        }
      }
    }
  }

  async exit(code = 0) {
    await this.stopRenderers()
    await this.redisExit()
    switch (global.start_type) {
      case "pm2":
        return util.exec("pnpm stop")
      case "external":
        return process.exit(255)
    }
    process.exit(code)
  }

  async restart() {
    if (this.restarting) return "重启正在进行中，请勿重复操作"
    this.restarting = true
    await this.stopRenderers()
    await this.redisExit()
    // 重启交接前先关闭前台 stdin readline、恢复终端 cooked 模式：
    // 否则旧进程带着 raw mode 退出,新进程冷启动间隙(慢速平台如 Termux 可达数秒)
    // 终端无回显、按键错乱,表现为"卡死/乱打字";全平台(execve/pm2/前台 spawn)统一走此清理
    try {
      const stdinSdk = Bot.stdin?.sdk
      if (stdinSdk) {
        stdinSdk.removeAllListeners?.("close")
        stdinSdk.close()
      }
      if (process.stdin?.isTTY && process.stdin.isRaw) process.stdin.setRawMode(false)
    } catch (err) {
      Bot.makeLog("debug", `重启终端交接清理失败(忽略)：${err?.message}`, this.id)
    }
    // execve 原地替换进程（PID 不变、接管原终端）。失败（如平台不支持/多线程限制）时
    // 不能中断重启流程，回退到下方正常重启，确保老进程可靠退出、新进程正常接管
    if (process.platform !== "win32") {
      try {
        process.execve?.(process.argv[0], process.argv, process.env)
      } catch (err) {
        Bot.makeLog("warn", `execve 重启不可用，回退常规重启：${err?.message}`, this.id)
      }
    }

    switch (global.start_type) {
      case "pm2":
        await util.exec("pnpm run restart")
        break
      case "internal":
        // 先创建新进程接管当前控制台窗口（stdio inherit、同进程组），
        // 成功后关闭 readline 恢复终端，最后退出旧进程
        util.cmdStart(process.argv[0], process.argv.slice(1))?.unref?.()
        const stdinSdk = Bot.stdin?.sdk
        if (stdinSdk) {
          stdinSdk.removeAllListeners?.("close")
          stdinSdk.close()
        }
        break
      default:
        // 前台运行（node .）时，用 spawn + stdio inherit 启动新进程接管控制台，
        // 避免 exec 管道方式导致新进程失去终端控制（不受控）
        util.cmdStart(process.argv[0], process.argv.slice(1))?.unref?.()
        break
    }
    process.exit()
  }
}
