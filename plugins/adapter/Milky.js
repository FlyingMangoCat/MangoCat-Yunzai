/**
 * Milky v1 协议适配器
 * 按 Milky 协议规范独立实现：HTTP API 调用 + WebSocket 事件流，事件与消息段
 * 在本适配器内直接映射为本体结构，与 OneBot 通道无复用关系。
 * 协议端（Lagrange.Milky / Yogurt / LuckyLilliaBot 等任一实现）提供统一标准服务，
 * 本适配器作为客户端主动连接，无需协议端反向 WS。
 */
import fs from "node:fs"
import path from "node:path"
import yaml from "yaml"
import WebSocket from "ws"

/** Milky 场景 → 本体消息类型 */
const SCENE_MAP = { friend: "private", group: "group", temp: "private" }

class MilkyAdapter {
  id = "milky"
  name = "Milky"
  timeout = 30000

  constructor() {
    /** 消息去重：self_id -> Set<message_id> */
    this.seenMsg = new Map()
    /** 重连退避：accountKey -> 毫秒 */
    this.reconnectDelay = new Map()
  }

  configPath = "config/config/milky.yaml"

  readConfig() {
    try {
      if (!fs.existsSync(this.configPath)) return []
      const data = yaml.parse(fs.readFileSync(this.configPath, "utf8")) || {}
      return (Array.isArray(data.accounts) ? data.accounts : [])
        .filter(i => i?.endpoint)
        .map((i, index) => ({
          key: `milky-${index + 1}`,
          endpoint: String(i.endpoint).replace(/\/+$/, ""),
          token: String(i.token || ""),
        }))
    } catch (err) {
      Bot.makeLog("error", [`读取 ${this.configPath} 失败`, err], this.id)
      return []
    }
  }

  /** ws(s):// 与 http(s):// 端点互转：事件流走 WS，API 走 HTTP */
  httpUrl(endpoint) {
    return endpoint.replace(/^ws/i, "http")
  }

  eventUrl(endpoint, token) {
    let base = endpoint
    if (/^https:\/\//.test(base)) base = base.replace(/^https/, "wss")
    else if (/^http:\/\//.test(base)) base = base.replace(/^http/, "ws")
    else if (/^ws:\/\//.test(base)) base = base.replace(/^ws/, "http").replace(/^http/, "ws")
    const url = new URL(`${base.replace(/^http/, "ws")}/event`)
    if (token) url.searchParams.set("access_token", token)
    return url.toString()
  }

  async callApi(bot, action, params = {}, timeout = this.timeout) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
      const res = await fetch(`${this.httpUrl(bot.endpoint)}/api/${action}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bot.token}`,
        },
        body: JSON.stringify(params),
        signal: controller.signal,
      })
      if (res.status === 401) throw new Error("鉴权失败（access_token 不匹配）")
      if (res.status === 404) throw new Error(`协议端不支持动作 ${action}`)
      if (res.status === 415) throw new Error("协议端拒绝请求（Content-Type 不支持）")
      const json = await res.json()
      if (json.status !== "ok") {
        throw new Error(`Milky 动作 ${action} 失败 retcode=${json.retcode}: ${json.message}`)
      }
      return json.data ?? {}
    } finally {
      clearTimeout(timer)
    }
  }

  connect(account) {
    const bot = { endpoint: account.endpoint, token: account.token }
    this.connectWs(bot, account)
  }

  connectWs(bot, account) {
    const ws = new WebSocket(this.eventUrl(bot.endpoint, bot.token), {
      headers: bot.token ? { Authorization: `Bearer ${bot.token}` } : {},
    })
    bot.ws = ws
    const retry = () => {
      const delay = Math.min(this.reconnectDelay.get(account.key) || 5000, 60000)
      setTimeout(() => this.connectWs(bot, account), delay)
      this.reconnectDelay.set(account.key, delay * 2)
    }
    ws.on("open", () => {
      this.reconnectDelay.set(account.key, 5000)
      Bot.makeLog("mark", `${this.name} 事件流已连接 ${bot.endpoint}/event`, account.key)
    })
    ws.on("message", data => this.resolveEvent(data, bot))
    ws.on("error", err => Bot.makeLog("error", ["事件流错误", err], account.key))
    ws.on("close", () => {
      Bot.makeLog("warn", "事件流断开，准备重连", account.key)
      if (bot.self_id) Bot[bot.self_id]?.ws === ws && delete Bot[bot.self_id].ws
      retry()
    })
  }

  resolveEvent(data, bot) {
    try {
      this.handleEvent(JSON.parse(data.toString()), bot)
    } catch (err) {
      Bot.makeLog("error", ["事件处理失败", err], bot.self_id || this.id)
    }
  }

  async handleEvent(event, bot) {
    if (!event?.event_type || typeof event.data !== "object") return
    const self_id = String(event.self_id)
    bot.self_id = self_id
    if (!Bot[self_id]) await this.registerBot(event, bot)
    else if (Bot[self_id].ws !== bot.ws) Bot[self_id].ws = bot.ws
    bot.data = event.data
    bot.time = event.time

    if (event.event_type === "message_receive") return this.dispatchMessage(event, bot)
    if (event.event_type === "message_recall") return this.dispatchRecall(event, bot)
    if (event.event_type.endsWith("_request") || event.event_type === "group_invitation")
      return this.dispatchRequest(event, bot)
    if (event.event_type !== "bot_offline") return this.dispatchNotice(event, bot)

    Bot.makeLog("warn", `机器人下线：${event.data.reason}`, self_id)
    this.dispatchNotice(event, bot, {
      post_type: "notice",
      notice_type: "bot_offline",
      sub_type: "offline",
      reason: event.data.reason,
    })
  }

  async registerBot(event, bot) {
    const previous = Bot[event.self_id]
    if (previous?.adapter === this && previous.ws?.close?.()) previous.ws.close()
    bot.data = event.data
    const adapter = this
    Bot[event.self_id] = {
      adapter,
      ws: bot.ws,
      endpoint: bot.endpoint,
      token: bot.token,

      get uin() {
        return this.info.uin ?? event.self_id
      },
      get nickname() {
        return this.info.nickname
      },
      get avatar() {
        return `https://q.qlogo.cn/g?b=qq&s=0&nk=${this.uin}`
      },

      stat: { start_time: event.time },
      model: "FMCYz",
      info: {},
      version: { id: adapter.id, name: adapter.name },

      pickFriend: adapter.pickFriend.bind(adapter, bot),
      get pickUser() {
        return this.pickFriend
      },
      getFriendArray: async () => [...(await adapter.friends(bot)).values()],
      getFriendList: async () => [...(await adapter.friends(bot)).keys()],
      getFriendMap: () => adapter.friends(bot),
      fl: new Map(),

      pickMember: adapter.pickMember.bind(adapter, bot),
      getGroupMemberInfo(group_id, user_id) {
        return adapter.memberInfo(bot, group_id, user_id)
      },
      pickGroup: adapter.pickGroup.bind(adapter, bot),
      getGroupArray: async () => [...(await adapter.groups(bot)).values()],
      getGroupList: async () => [...(await adapter.groups(bot)).keys()],
      getGroupMap: () => adapter.groups(bot),
      getGroupMemberMap: async group_id => {
        const map = new Map()
        for (const i of await adapter.memberList(bot, group_id)) map.set(i.user_id, i)
        return map
      },
      gl: new Map(),
      gml: new Map(),

      request_list: [],
      getSystemMsg() {
        return this.request_list
      },
      setFriendAddRequest: (...args) => adapter.setFriendAddRequest(bot, ...args),
      setGroupAddRequest: (...args) => adapter.setGroupAddRequest(bot, ...args),

      setNickname: nickname => adapter.callApi(bot, "set_nickname", { new_nickname: nickname }),
      setProfile: profile => profile?.nickname && adapter.callApi(bot, "set_nickname", { new_nickname: profile.nickname }),
      setAvatar: file => adapter.setAvatar(bot, file),
      setBio: bio => adapter.callApi(bot, "set_bio", { new_bio: bio }),

      cookies: {},
      getCookies(domain) {
        return adapter
          .callApi(this, "get_cookies", { domain })
          .then(i => (this.cookies[domain] = i.cookies))
          .catch(() => undefined)
      },
      getCsrfToken() {
        return adapter
          .callApi(this, "get_csrf_token")
          .then(i => i.csrf_token)
          .catch(() => undefined)
      },

      sendApi: (action, params, timeout) => adapter.callApi(bot, action, params, timeout),
      callApi: (action, params, timeout) => adapter.callApi(bot, action, params, timeout),
    }
    bot.bot = Bot[event.self_id]
    if (!Bot.uins.includes(event.self_id)) Bot.uins.push(event.self_id)

    try {
      bot.bot.info = await adapter.callApi(bot, "get_login_info")
      const impl = await adapter.callApi(bot, "get_impl_info").catch(() => ({}))
      bot.bot.version = {
        ...impl,
        id: adapter.id,
        name: adapter.name,
        get version() {
          return `${this.impl_name || "Milky"} v${this.impl_version || "1"}`
        },
      }
    } catch (err) {
      Bot.makeLog("error", ["拉取账号信息失败", err], event.self_id)
    }

    Bot.makeLog("mark", `${adapter.name}(${adapter.id}) 已连接`, event.self_id)
    Bot.em(`connect.${event.self_id}`, { self_id: event.self_id, bot })
    bot.bot.getFriendMap().catch(() => {})
    bot.bot.getGroupMemberMap().catch(() => {})
    for (const [id, group] of await adapter.groups(bot))
      adapter.memberList(bot, id).then(list => bot.bot.gml.set(id, new Map(list.map(i => [i.user_id, i])))).catch(() => {})
  }

  /** 消息 ID 编解码：本体侧字符串 ID ↔ Milky 三元组 (scene, peer_id, message_seq) */
  encodeId(scene, peer_id, message_seq) {
    return `milky:${scene}:${peer_id}:${message_seq}`
  }

  decodeId(message_id) {
    if (typeof message_id !== "string" || !message_id.startsWith("milky:")) return null
    const [, scene, peer_id, seq] = message_id.split(":")
    if (!scene || !peer_id || !seq) return null
    return { scene, peer_id: Number(peer_id), message_seq: Number(seq) }
  }

  /** Milky 接收消息段数组 → 本体段数组 */
  normalizeSegments(segments, ctx = {}) {
    const array = []
    for (const seg of segments || []) {
      const d = seg.data || {}
      switch (seg.type) {
        case "text":
          array.push({ type: "text", text: d.text })
          break
        case "mention":
          array.push({ type: "at", qq: String(d.user_id) })
          break
        case "mention_all":
          array.push({ type: "at", qq: "all" })
          break
        case "face":
          array.push({ type: "face", id: d.face_id })
          break
        case "reply":
          array.push({
            type: "reply",
            id: this.encodeId(ctx.scene || "friend", ctx.peer_id, d.message_seq),
          })
          break
        case "image":
          array.push({
            type: "image",
            url: d.temp_url,
            file: d.temp_url,
            summary: d.summary,
            sub_type: d.sub_type,
          })
          break
        case "record":
          array.push({ type: "record", url: d.temp_url, file: d.temp_url })
          break
        case "video":
          array.push({ type: "video", url: d.temp_url, file: d.temp_url })
          break
        case "file":
          array.push({
            type: "file",
            name: d.file_name,
            fid: d.file_id,
            file_id: d.file_id,
            size: d.file_size,
            hash: d.file_hash,
          })
          break
        case "forward":
          array.push({ type: "forward", id: d.forward_id, title: d.title, summary: d.summary })
          break
        case "market_face":
          array.push({ type: "mface", emoji_id: d.emoji_id, url: d.url, summary: d.summary })
          break
        case "light_app":
          array.push({ type: "json", data: d.json_payload })
          break
        case "xml":
          array.push({ type: "xml", data: d.xml_payload, service_id: d.service_id })
          break
        case "markdown":
          array.push({ type: "text", text: d.content })
          break
        default:
          array.push({ type: seg.type, ...d })
      }
    }
    return array
  }

  /** 本体段数组 → raw_message 文本 */
  textOf(segments) {
    return (segments || [])
      .map(i => {
        switch (i.type) {
          case "text":
            return i.text
          case "at":
            return `@${i.qq}`
          case "face":
            return `[表情${i.id ?? ""}]`
          case "image":
            return "[图片]"
          case "record":
            return "[语音]"
          case "video":
            return "[视频]"
          case "file":
            return `[文件:${i.name || i.file || ""}]`
          case "forward":
            return "[合并转发]"
          case "json":
            return "[JSON]"
          case "xml":
            return "[XML]"
          default:
            return ""
        }
      })
      .join("")
  }

  /** 消息事件 → 本体 message 事件结构 */
  dispatchMessage(event, bot) {
    const d = event.data
    const scene = d.message_scene
    const message = this.normalizeSegments(d.segments, { scene, peer_id: d.peer_id })
    const data = {
      bot,
      self_id: event.self_id,
      time: d.time || event.time,
      post_type: "message",
      message_type: SCENE_MAP[scene] || "private",
      sub_type: scene === "group" ? "normal" : scene,
      user_id: d.sender_id,
      message_id: this.encodeId(scene, d.peer_id, d.message_seq),
      message_seq: d.message_seq,
      message,
      raw_message: this.textOf(message),
      sender: { user_id: d.sender_id },
    }
    /* 同一消息可能被协议端重复推送，按 message_id 去重防止重复回复 */
    const seen = this.seenMsg.get(event.self_id) ?? new Set()
    if (seen.has(data.message_id)) return
    seen.add(data.message_id)
    if (seen.size > 500) {
      const keys = seen.keys()
      while (seen.size > 400) seen.delete(keys.next().value)
    }
    this.seenMsg.set(event.self_id, seen)

    if (scene === "group") {
      data.group_id = d.peer_id
      const member = d.group_member || {}
      data.group_name = d.group?.group_name
      data.sender = {
        user_id: d.sender_id,
        nickname: member.card || member.nickname,
        card: member.card,
        role: member.role,
      }
    } else {
      const friend = d.friend || {}
      data.sender = {
        user_id: d.sender_id,
        nickname: friend.nickname || friend.remark,
        remark: friend.remark,
      }
      if (scene === "temp" && d.group) {
        data.temp_source_group = d.group.group_id
        data.sub_type = "temp"
      }
    }

    Bot.makeLog(
      "info",
      `${scene === "group" ? "群" : "好友"}消息：${data.raw_message}`,
      `${event.self_id} <= ${d.peer_id}, ${d.sender_id}`,
      true,
    )
    Bot.em(`${data.post_type}.${data.message_type}.${data.sub_type}`, data)
  }

  dispatchRecall(event, bot) {
    const d = event.data
    const data = {
      bot,
      self_id: event.self_id,
      time: event.time,
      post_type: "notice",
      notice_type: "recall",
      sub_type: d.message_scene === "group" ? "group" : "friend",
      user_id: d.sender_id,
      operator_id: d.operator_id,
      message_id: this.encodeId(d.message_scene, d.peer_id, d.message_seq),
    }
    if (d.message_scene === "group") data.group_id = d.peer_id
    else data.friend_id = d.peer_id
    Bot.makeLog(
      "info",
      `${d.message_scene === "group" ? "群" : "好友"}消息撤回：${data.message_id}`,
      event.self_id,
    )
    Bot.em(`${data.post_type}.${data.notice_type}.${data.sub_type}`, data)
  }

  /** 好友/群申请与邀请 → 本体 request 事件 */
  dispatchRequest(event, bot) {
    const d = event.data
    const self_id = event.self_id
    let data
    switch (event.event_type) {
      case "friend_request":
        data = {
          request_type: "friend",
          sub_type: "add",
          user_id: d.initiator_id,
          comment: d.comment,
          flag: d.initiator_uid,
        }
        break
      case "group_join_request":
        data = {
          request_type: "group",
          sub_type: "add",
          group_id: d.group_id,
          user_id: d.initiator_id,
          comment: d.comment,
          flag: `${d.notification_seq}|${d.group_id}|join_request`,
        }
        break
      case "group_invited_join_request":
        data = {
          request_type: "group",
          sub_type: "invite",
          group_id: d.group_id,
          user_id: d.target_user_id,
          initiator_id: d.initiator_id,
          comment: "",
          flag: `${d.notification_seq}|${d.group_id}|invited_join_request`,
        }
        break
      case "group_invitation":
        data = {
          request_type: "group",
          sub_type: "invite",
          group_id: d.group_id,
          user_id: d.initiator_id,
          comment: "",
          flag: `${d.invitation_seq}|${d.group_id}|invitation`,
        }
        break
      default:
        return
    }
    data.bot = bot
    data.self_id = self_id
    data.time = event.time
    data.post_type = "request"
    data.request_type ||= "group"
    data.type = data.request_type

    bot.bot?.request_list?.push(data)
    Bot.em(`${data.post_type}.${data.request_type}`, data)
  }

  /** 通知类事件 → 本体 notice 事件（override 传入时直接使用） */
  dispatchNotice(event, bot, override) {
    let data = override
    if (!data) {
      const d = event.data
      data = { bot, self_id: event.self_id, time: event.time }
      switch (event.event_type) {
        case "friend_nudge":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "notify",
            sub_type: "poke",
            user_id: d.user_id,
            target_id: d.user_id,
            action: d.display_action,
            suffix: d.display_suffix,
          })
          break
        case "group_nudge":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "notify",
            sub_type: "poke",
            group_id: d.group_id,
            user_id: d.sender_id,
            target_id: d.receiver_id,
            action: d.display_action,
            suffix: d.display_suffix,
          })
          break
        case "friend_file_upload":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "offline_file",
            user_id: d.user_id,
            file: { name: d.file_name, size: d.file_size, fid: d.file_id, hash: d.file_hash },
          })
          break
        case "group_file_upload":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "group_upload",
            group_id: d.group_id,
            user_id: d.user_id,
            file: { name: d.file_name, size: d.file_size, fid: d.file_id },
          })
          break
        case "group_admin_change":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "group_admin",
            sub_type: d.is_set ? "set" : "unset",
            group_id: d.group_id,
            user_id: d.user_id,
            operator_id: d.operator_id,
          })
          break
        case "group_member_increase":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "group_increase",
            sub_type: d.invitor_id ? "invite" : "approve",
            group_id: d.group_id,
            user_id: d.user_id,
            operator_id: d.operator_id,
          })
          break
        case "group_member_decrease":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "group_decrease",
            sub_type: d.operator_id ? "kick" : "leave",
            group_id: d.group_id,
            user_id: d.user_id,
            operator_id: d.operator_id,
          })
          break
        case "group_mute":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "group_ban",
            sub_type: d.duration > 0 ? "ban" : "lift_ban",
            group_id: d.group_id,
            user_id: d.user_id,
            operator_id: d.operator_id,
            duration: d.duration,
          })
          break
        case "group_whole_mute":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "group_ban",
            sub_type: d.is_mute ? "ban" : "lift_ban",
            group_id: d.group_id,
            user_id: 0,
            operator_id: d.operator_id,
            duration: d.is_mute ? -1 : 0,
          })
          break
        case "group_message_reaction":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "group_msg_emoji_like",
            group_id: d.group_id,
            user_id: d.user_id,
            message_id: this.encodeId("group", d.group_id, d.message_seq),
            face_id: d.face_id,
            is_add: d.reaction_type ? d.is_add : d.is_add,
          })
          break
        case "group_essence_message_change":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "essence",
            sub_type: d.is_set ? "add" : "delete",
            group_id: d.group_id,
            message_id: this.encodeId("group", d.group_id, d.message_seq),
            operator_id: d.operator_id,
          })
          break
        case "group_name_change":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "group_name",
            group_id: d.group_id,
            new_group_name: d.new_group_name,
            operator_id: d.operator_id,
          })
          break
        case "group_disband":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "group_disband",
            group_id: d.group_id,
            operator_id: d.operator_id,
          })
          break
        case "peer_pin_change":
          Object.assign(data, {
            post_type: "notice",
            notice_type: "peer_pin",
            sub_type: d.message_scene,
            peer_id: d.peer_id,
            is_pinned: d.is_pinned,
          })
          break
        default:
          Bot.makeLog("debug", `未处理的 Milky 事件：${event.event_type}`, event.self_id)
          return
      }
    }
    const name = `${data.post_type}.${data.notice_type}${data.sub_type ? `.${data.sub_type}` : ""}`
    /* 通知事件同样经过黑名单群过滤 */
    Bot.em(name, data)
  }

  /** 文件 URI 归一：本地路径与 Buffer 转 base64://，http(s) 直传 */
  async toUri(file) {
    if (!file) return file
    if (typeof file === "string" && /^(https?|base64|file):\/\//.test(file)) return file
    const buf = await Bot.Buffer(file, { http: true, size: 10485760 })
    if (Buffer.isBuffer(buf)) return `base64://${buf.toString("base64")}`
    return file
  }

  /**
   * 本体段数组 → Milky OutgoingSegment 数组
   * @returns {{ segments: [], nodes: [], files: [] }}
   */
  async buildMessage(msg, ctx = {}) {
    if (!Array.isArray(msg)) msg = [msg]
    const segments = []
    const nodes = []
    const files = []
    for (const item of msg) {
      let seg = typeof item === "object" ? { ...item } : { type: "text", text: String(item) }
      switch (seg.type) {
        case "text":
          if (seg.text != null) segments.push({ type: "text", data: { text: String(seg.text) } })
          break
        case "at": {
          const qq = String(seg.qq ?? seg.id)
          if (qq === "all") segments.push({ type: "mention_all", data: {} })
          else segments.push({ type: "mention", data: { user_id: Number(qq) || qq } })
          break
        }
        case "face":
          segments.push({ type: "face", data: { face_id: String(seg.id ?? seg.face_id ?? "") } })
          break
        case "reply": {
          const decoded = this.decodeId(seg.id)
          const seq = decoded?.message_seq ?? Number(seg.id)
          if (seq) segments.push({ type: "reply", data: { message_seq: seq } })
          break
        }
        case "image":
          segments.push({
            type: "image",
            data: {
              uri: await this.toUri(seg.file || seg.url),
              summary: seg.summary,
              sub_type: seg.sub_type === "sticker" ? "sticker" : "normal",
            },
          })
          break
        case "record":
          segments.push({ type: "record", data: { uri: await this.toUri(seg.file || seg.url) } })
          break
        case "video":
          segments.push({ type: "video", data: { uri: await this.toUri(seg.file || seg.url) } })
          break
        case "json":
          segments.push({
            type: "light_app",
            data: { json_payload: typeof seg.data === "string" ? seg.data : JSON.stringify(seg.data) },
          })
          break
        case "xml":
          segments.push({
            type: "xml",
            data: {
              service_id: Number(seg.service_id) || 1,
              xml_payload: typeof seg.data === "string" ? seg.data : JSON.stringify(seg.data),
            },
          })
          break
        case "node": {
          const list = Array.isArray(seg.data) ? seg.data : [seg.data]
          for (const node of list) {
            const content = node.content ?? node.message ?? node
            nodes.push({
              user_id: Number(node.user_id) || Number(ctx.self_id) || 10000,
              sender_name: String(node.nickname || node.name || node.sender_name || "消息"),
              segments: (await this.buildMessage(content, ctx)).segments,
            })
          }
          break
        }
        case "file":
          files.push({ file: seg.file || seg.url, name: seg.name })
          break
        case "raw":
          segments.push(seg.data)
          break
        default:
          break
      }
    }
    return { segments, nodes, files }
  }

  /** 发送管线：合并转发、剥离的文件、正文消息依次发出 */
  async sendOut(msg, send, sendForwardMsg, sendFile) {
    const { segments, nodes, files } = await this.buildMessage(msg)
    if (nodes.length) segments.push({ type: "forward", data: { messages: nodes } })
    const ret = []
    for (const { file, name } of files) ret.push(await sendFile(file, name))
    if (segments.length) ret.push(await send(segments))
    if (ret.length === 1) return ret[0]
    const message_id = []
    for (const i of ret) if (i?.message_id) message_id.push(i.message_id)
    return { data: ret, message_id }
  }

  async sendFriendMsg(bot, user_id, msg) {
    return this.sendOut(
      msg,
      async segments => {
        Bot.makeLog("info", `发送好友消息：${this.textOf(this.normalizeSegments(segments))}`, `${bot.self_id} => ${user_id}`, true)
        const data = await this.callApi(bot, "send_private_message", { user_id, message: segments })
        return {
          message_id: this.encodeId("friend", user_id, data.message_seq),
          message_seq: data.message_seq,
          time: data.time,
        }
      },
      nodes => this.sendFriendForward(bot, user_id, nodes),
      (file, name) => this.sendFriendFile(bot, user_id, file, name),
    )
  }

  async sendGroupMsg(bot, group_id, msg) {
    return this.sendOut(
      msg,
      async segments => {
        Bot.makeLog("info", `发送群消息：${this.textOf(this.normalizeSegments(segments))}`, `${bot.self_id} => ${group_id}`, true)
        const data = await this.callApi(bot, "send_group_message", { group_id, message: segments })
        return {
          message_id: this.encodeId("group", group_id, data.message_seq),
          message_seq: data.message_seq,
          time: data.time,
        }
      },
      nodes => this.sendGroupForward(bot, group_id, nodes),
      (file, name) => this.sendGroupFile(bot, group_id, file, undefined, name),
    )
  }

  async sendFriendForward(bot, user_id, nodes) {
    const data = await this.callApi(bot, "send_private_message", {
      user_id,
      message: [{ type: "forward", data: { messages: nodes } }],
    })
    return { message_id: this.encodeId("friend", user_id, data.message_seq) }
  }

  async sendGroupForward(bot, group_id, nodes) {
    const data = await this.callApi(bot, "send_group_message", {
      group_id,
      message: [{ type: "forward", data: { messages: nodes } }],
    })
    return { message_id: this.encodeId("group", group_id, data.message_seq) }
  }

  async recall(bot, message_id) {
    if (!Array.isArray(message_id)) message_id = [message_id]
    const msgs = []
    for (const id of message_id) {
      const decoded = this.decodeId(id)
      if (!decoded) {
        msgs.push({ error: `无法解析的消息 ID：${id}` })
        continue
      }
      const action =
        decoded.scene === "group" ? "recall_group_message" : "recall_private_message"
      const key = decoded.scene === "group" ? "group_id" : "user_id"
      await this.callApi(bot, action, { [key]: decoded.peer_id, message_seq: decoded.message_seq })
      msgs.push({ message_id: id })
    }
    return msgs.length === 1 ? msgs[0] : msgs
  }

  async getMessage(bot, message_id) {
    const decoded = this.decodeId(message_id)
    if (!decoded) throw new Error(`无法解析的消息 ID：${message_id}`)
    const msg = await this.callApi(bot, "get_message", decoded)
    return {
      ...msg,
      message_id,
      self_id: bot.self_id,
      user_id: msg.sender_id,
      group_id: decoded.scene === "group" ? decoded.peer_id : undefined,
      message: this.normalizeSegments(msg.segments, { scene: decoded.scene, peer_id: decoded.peer_id }),
      raw_message: this.textOf(this.normalizeSegments(msg.segments)),
    }
  }

  async getHistory(bot, scene, peer_id, message_seq, count = 20, reverseOrder = true) {
    const key = scene === "group" ? "group_id" : "user_id"
    const res = await this.callApi(bot, "get_history_messages", {
      message_scene: scene,
      [key]: peer_id,
      start_message_seq: message_seq || undefined,
      limit: Math.min(count || 20, 30),
    })
    return (res.messages || [])
      .map(i => ({
        ...i,
        user_id: i.sender_id,
        group_id: scene === "group" ? peer_id : undefined,
        message_id: this.encodeId(scene, peer_id, i.message_seq),
        message: this.normalizeSegments(i.segments, { scene, peer_id }),
        raw_message: this.textOf(this.normalizeSegments(i.segments)),
      }))
      .sort((a, b) => (reverseOrder ? b.message_seq - a.message_seq : a.message_seq - b.message_seq))
  }

  async getForwardMsg(bot, forward_id) {
    const res = await this.callApi(bot, "get_forwarded_messages", { forward_id })
    return (res.messages || []).map(i => ({
      ...i,
      user_id: i.sender_id,
      message: this.normalizeSegments(i.segments),
      raw_message: this.textOf(this.normalizeSegments(i.segments)),
    }))
  }

  async sendFriendFile(bot, user_id, file, name = path.basename(String(file))) {
    const data = await this.callApi(bot, "upload_private_file", {
      user_id,
      file_uri: await this.toUri(file),
      file_name: name,
    })
    return { message_id: data.file_id, file_id: data.file_id }
  }

  async sendGroupFile(bot, group_id, file, folder, name = path.basename(String(file))) {
    const data = await this.callApi(bot, "upload_group_file", {
      group_id,
      parent_folder_id: folder || "/",
      file_uri: await this.toUri(file),
      file_name: name,
    })
    return { message_id: data.file_id, file_id: data.file_id }
  }

  async setAvatar(bot, file) {
    return this.callApi(bot, "set_avatar", { uri: await this.toUri(file) })
  }

  async setFriendAddRequest(bot, flag, approve = true, remark) {
    const params = { initiator_uid: String(flag), is_filtered: false }
    if (approve) return this.callApi(bot, "accept_friend_request", params)
    return this.callApi(bot, "reject_friend_request", { ...params, reason: remark })
  }

  async setGroupAddRequest(bot, flag, approve = true, reason) {
    /* flag 编码：seq|group_id|类型（join_request / invited_join_request / invitation） */
    const [seq, group_id, kind = "join_request"] = String(flag).split("|")
    if (kind === "invitation") {
      const params = { group_id: Number(group_id), invitation_seq: Number(seq) }
      return approve
        ? this.callApi(bot, "accept_group_invitation", params)
        : this.callApi(bot, "reject_group_invitation", { ...params, reason })
    }
    const params = {
      notification_seq: Number(seq),
      notification_type: kind === "invited_join_request" ? "invited_join_request" : "join_request",
      group_id: Number(group_id),
      is_filtered: false,
    }
    return approve
      ? this.callApi(bot, "accept_group_request", params)
      : this.callApi(bot, "reject_group_request", { ...params, reason })
  }

  /** 缓存式好友/群列表 */
  async friends(bot) {
    if (bot.bot?.fl?.size) return bot.bot.fl
    const res = await this.callApi(bot, "get_friend_list", { no_cache: false })
    const map = new Map()
    for (const i of res.friends || []) map.set(i.user_id, i)
    if (bot.bot) for (const [k, v] of map) bot.bot.fl.set(k, v)
    return map
  }

  async groups(bot) {
    if (bot.bot?.gl?.size) return bot.bot.gl
    const res = await this.callApi(bot, "get_group_list", { no_cache: false })
    const map = new Map()
    for (const i of res.groups || []) map.set(i.group_id, i)
    if (bot.bot) for (const [k, v] of map) bot.bot.gl.set(k, v)
    return map
  }

  async memberList(bot, group_id) {
    const res = await this.callApi(bot, "get_group_member_list", { group_id, no_cache: false })
    return (res.members || []).map(i => this.wrapMember(bot, group_id, i))
  }

  async memberInfo(bot, group_id, user_id) {
    const res = await this.callApi(bot, "get_group_member_info", { group_id, user_id, no_cache: false })
    return this.wrapMember(bot, group_id, res.member || res)
  }

  wrapMember(bot, group_id, member) {
    return {
      ...member,
      group_id,
      get is_owner() {
        return member.role === "owner"
      },
      get is_admin() {
        return member.role === "admin"
      },
      get is_friend() {
        return false
      },
      getAvatarUrl() {
        return `https://q.qlogo.cn/g?b=qq&s=0&nk=${member.user_id}`
      },
    }
  }

  pickFriend(bot, user_id) {
    user_id = Number(user_id)
    const adapter = this
    return {
      user_id,
      get name() {
        return bot.bot?.fl.get(user_id)?.nickname || bot.bot?.fl.get(user_id)?.remark
      },
      get nickname() {
        return this.name
      },
      get info() {
        return bot.bot?.fl.get(user_id) || { user_id }
      },
      get avatar() {
        return `https://q.qlogo.cn/g?b=qq&s=0&nk=${user_id}`
      },
      getAvatarUrl() {
        return this.avatar
      },
      async getInfo(no_cache = false) {
        if (no_cache) bot.bot?.fl.delete(user_id)
        const map = await adapter.friends(bot)
        return map.get(user_id) || { user_id }
      },
      getMsg: message_id => adapter.getMessage(bot, message_id),
      sendMsg: msg => adapter.sendFriendMsg(bot, user_id, msg),
      recallMsg: message_id => adapter.recall(bot, message_id),
      sendFile: (file, name = path.basename(String(file))) =>
        adapter.sendFriendFile(bot, user_id, file, name),
      sendForwardMsg: nodes => adapter.sendFriendForward(bot, user_id, nodes),
      getChatHistory: (message_seq, count, reverseOrder = true) =>
        adapter.getHistory(bot, "friend", user_id, message_seq, count, reverseOrder),
      poke: is_self => adapter.callApi(bot, "send_friend_nudge", { user_id, is_self: Boolean(is_self) }),
      like: times => adapter.callApi(bot, "send_profile_like", { user_id, count: times || 1 }),
    }
  }

  pickMember(bot, group_id, user_id) {
    group_id = Number(group_id)
    user_id = Number(user_id)
    const adapter = this
    const member = {
      group_id,
      user_id,
      get info() {
        return bot.bot?.gml.get(group_id)?.get(user_id) || { group_id, user_id }
      },
      get nickname() {
        return this.info.nickname
      },
      get card() {
        return this.info.card || this.info.nickname
      },
      get is_owner() {
        return this.info.role === "owner"
      },
      get is_admin() {
        return this.info.role === "admin"
      },
      get is_friend() {
        return false
      },
      getAvatarUrl() {
        return `https://q.qlogo.cn/g?b=qq&s=0&nk=${user_id}`
      },
      async getInfo(no_cache = false, refresh = false) {
        if (no_cache || refresh || !bot.bot?.gml.get(group_id)?.get(user_id))
          return adapter.memberInfo(bot, group_id, user_id)
        return this.info
      },
      sendMsg: msg => adapter.sendGroupMsg(bot, group_id, msg),
      recallMsg: message_id => adapter.recall(bot, message_id),
      kick: reject_add_request =>
        adapter.callApi(bot, "kick_group_member", { group_id, user_id, reject_add_request: Boolean(reject_add_request) }),
      ban: duration =>
        adapter.callApi(bot, "set_group_member_mute", { group_id, user_id, duration: duration || 0 }),
      setCard: card => adapter.callApi(bot, "set_group_member_card", { group_id, user_id, card }),
      setTitle: special_title =>
        adapter.callApi(bot, "set_group_member_special_title", { group_id, user_id, special_title }),
    }
    return member
  }

  pickGroup(bot, group_id) {
    group_id = Number(group_id)
    const adapter = this
    return {
      group_id,
      get name() {
        return bot.bot?.gl.get(group_id)?.group_name
      },
      get group_name() {
        return this.name
      },
      get info() {
        return bot.bot?.gl.get(group_id) || { group_id }
      },
      get avatar() {
        return `https://p.qlogo.cn/gh/${group_id}/${group_id}/640`
      },
      getAvatarUrl() {
        return this.avatar
      },
      async getInfo(no_cache = false) {
        if (no_cache) bot.bot?.gl.delete(group_id)
        const map = await adapter.groups(bot)
        return map.get(group_id) || { group_id }
      },
      getMemberList: () => adapter.memberList(bot, group_id),
      getMemberMap: async () => {
        const map = new Map()
        for (const i of await adapter.memberList(bot, group_id)) map.set(i.user_id, i)
        return map
      },
      pickMember: user_id => adapter.pickMember(bot, group_id, user_id),
      getMsg: message_id => adapter.getMessage(bot, message_id),
      sendMsg: msg => adapter.sendGroupMsg(bot, group_id, msg),
      recallMsg: message_id => adapter.recall(bot, message_id),
      sendFile: (file, name = path.basename(String(file))) =>
        adapter.sendGroupFile(bot, group_id, file, undefined, name),
      sendForwardMsg: nodes => adapter.sendGroupForward(bot, group_id, nodes),
      getChatHistory: (message_seq, count, reverseOrder = true) =>
        adapter.getHistory(bot, "group", group_id, message_seq, count, reverseOrder),
      setName: group_name => adapter.callApi(bot, "set_group_name", { group_id, new_group_name: group_name }),
      setAvatar: file => adapter.setGroupAvatar(bot, group_id, file),
      setAdmin: (user_id, enable = true) =>
        adapter.callApi(bot, "set_group_member_admin", { group_id, user_id, is_set: Boolean(enable) }),
      setCard: (user_id, card) =>
        adapter.callApi(bot, "set_group_member_card", { group_id, user_id, card }),
      setTitle: (user_id, special_title) =>
        adapter.callApi(bot, "set_group_member_special_title", { group_id, user_id, special_title }),
      banMember: (user_id, duration = 600) =>
        adapter.callApi(bot, "set_group_member_mute", { group_id, user_id, duration }),
      banAll: (enable = true) =>
        adapter.callApi(bot, "set_group_whole_mute", { group_id, is_mute: Boolean(enable) }),
      kickMember: (user_id, reject_add_request = false) =>
        adapter.callApi(bot, "kick_group_member", { group_id, user_id, reject_add_request }),
      leave: () => adapter.callApi(bot, "quit_group", { group_id }),
      announce: content => adapter.callApi(bot, "send_group_announcement", { group_id, content }),
      getAnnouncements: () => adapter.callApi(bot, "get_group_announcements", { group_id }),
      getEssenceMessageList: (page_index = 0, page_size = 20) =>
        adapter.callApi(bot, "get_group_essence_messages", { group_id, page_index, page_size }),
      setEssenceMessage: (message_seq, is_set = true) =>
        adapter.callApi(bot, "set_group_essence_message", { group_id, message_seq, is_set }),
      reaction: (message_seq, reaction, is_add = true) =>
        adapter.callApi(bot, "send_group_message_reaction", {
          group_id,
          message_seq,
          reaction: String(reaction),
          is_add: Boolean(is_add),
        }),
      nudge: user_id => adapter.callApi(bot, "send_group_nudge", { group_id, user_id }),
      getNotifications: params => adapter.callApi(bot, "get_group_notifications", params),
      getFiles: (parent_folder_id = "/") =>
        adapter.callApi(bot, "get_group_files", { group_id, parent_folder_id }),
      createFolder: folder_name => adapter.callApi(bot, "create_group_folder", { group_id, folder_name }),
      getFileUrl: file_id =>
        adapter
          .callApi(bot, "get_group_file_download_url", { group_id, file_id })
          .then(i => i.download_url),
    }
  }

  async setGroupAvatar(bot, group_id, file) {
    return this.callApi(bot, "set_group_avatar", { group_id, image_uri: await this.toUri(file) })
  }

  async load() {
    const accounts = this.readConfig()
    if (!accounts.length) {
      Bot.makeLog("info", "Milky 未配置账号（config/config/milky.yaml），跳过加载", this.id)
      return
    }
    for (const account of accounts) {
      this.connect(account)
    }
  }
}

const MilkyAdapterInstance = new MilkyAdapter()
Bot.adapter.push(MilkyAdapterInstance)
export { MilkyAdapterInstance as MilkyAdapter }
