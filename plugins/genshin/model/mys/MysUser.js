/**
 * MysUser 米游社用户类
 * 主键ltuid
 *
 * 一个MysUser对应一个有效CK
 * 一个MysUser可能有多个MysUid关联记录
 */
import DailyCache from "./DailyCache.js"
import BaseModel from "./BaseModel.js"
import NoteUser from "./NoteUser.js"
import MysApi from "./mysApi.js"
import MysUtil from "./MysUtil.js"
import lodash from "lodash"
import crypto from "node:crypto"
import fetch from "node-fetch"
import { MysUserDB, UserDB } from "../db/index.js"

// stoken 换票接口（dst_token_type: 2=ltoken_v2 / 4=cookie_token_v2）
// 老的 getLTokenBySToken / getCookieAccountInfoBySToken 已废弃，固定返回 -464
const API_EXCHANGE = "https://passport-api.mihoyo.com/account/ma-cn-session/app/exchange"
const EXCHANGE_APP_VERSION = "2.106.2"
const EXCHANGE_PASSPORT_VERSION = "2.44.0"

function randomString(n) {
  return lodash.sampleSize(
    "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
    n,
  ).join("")
}

function ds(data) {
  const t = Math.floor(Date.now() / 1000)
  const r = randomString(6)
  const h = crypto.createHash("md5").update(`salt=JwYDpKvLj6MrMqqYU6jTKF17KNO2PXoS&t=${t}&r=${r}&b=${data}&q=`).digest("hex")
  return `${t},${r},${h}`
}

// 换票请求的设备指纹（模块级固定，同一次会话保持一致）
const EXCHANGE_DEVICE_ID = randomString(32).toUpperCase()
const EXCHANGE_LIFECYCLE_ID = crypto.randomBytes(5).toString("hex")

/**
 * 用 v2 stoken 换取 ltoken_v2 / cookie_token_v2
 * @param {string} stoken v2_ 开头的 stoken
 * @param {string} mid 账号 mid（v2 票据换票必传，否则接口无法校验）
 * @param {2|4} dstTokenType 2=ltoken_v2，4=cookie_token_v2
 */
async function exchangeToken(stoken, mid, dstTokenType) {
  const body = JSON.stringify({
    dst_token_type: dstTokenType,
    src_token: { token: stoken, token_type: 1 },
    mid,
  })
  try {
    const res = await fetch(API_EXCHANGE, {
      method: "post",
      body,
      headers: {
        "content-type": "application/json",
        DS: ds(body),
        "User-Agent": `Mozilla/5.0 (Linux; Android 12; Unspecified Device) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/103.0.5060.129 Mobile Safari/537.36 miHoYoBBS/${EXCHANGE_APP_VERSION}`,
        "x-rpc-app_version": EXCHANGE_APP_VERSION,
        "x-rpc-client_type": "2",
        "x-rpc-app_id": "bll8iq97cem8",
        "x-rpc-device_id": EXCHANGE_DEVICE_ID,
        "x-rpc-device_name": "Mihoyo Capture",
        "x-rpc-device_model": "Mi 14",
        "x-rpc-game_biz": "bbs_cn",
        "x-rpc-sdk_version": EXCHANGE_PASSPORT_VERSION,
        "x-rpc-account_version": EXCHANGE_PASSPORT_VERSION,
        "x-rpc-lifecycle_id": EXCHANGE_LIFECYCLE_ID,
      },
    })
    return await res.json()
  } catch (err) {
    logger.error("[刷新ck] exchange 请求异常:", err)
    return null
  }
}

const tables = {
  // ltuid-uid 查询表
  // 表结构：Key-List (key:ltuid，list-item: uid)
  detail: "query-detail",

  // ltuid-uid 关系表，用于存储ltuid对应uid列表，一个uid仅属于一个ltuid
  // 表结构：Key-List (key:ltuid， value:uid/qq)
  uid: "ltuid-uid",

  // ltuid-ck 关系表，用于存储ltuid对应ck信息
  // 表结构：Key-Value (key:ltuid， value:ck)
  ck: "ltuid-ck",

  // ltuid-qq 关系表，用于存储ltuid对应qq，一个ltuid可被多个qq绑定
  // 表结构：Key-Value (key:ltuid， value:[qq])
  // 因为一个qq可以绑定多个ltuid，所以不适宜用Key-List
  qq: "ltuid-qq",

  // ltuid 已删除的uid查询，供解绑ltuid后重新绑回的查询记录恢复
  // 表结构：Key-Value (key:ltuid，value：序列化uid数组）
  del: "del-detail",
}

export default class MysUser extends BaseModel {
  constructor(ltuid) {
    super()
    if (!ltuid) {
      return false
    }
    // 检查实例缓存
    let self = this._getThis("mys", ltuid)
    if (!self) {
      self = this
    }
    this.ltuid = ltuid
    return self._cacheThis()
  }

  // 可传入ltuid、cookie、ck对象来创建MysUser实例

  get uid() {
    return this.uids?.gs?.[0] || ""
  }

  // 在仅传入ltuid时，必须是之前传入过的才能被识别
  static async create(ltuid, db = false) {
    ltuid = MysUtil.getLtuid(ltuid)
    if (!ltuid) {
      return false
    }
    let mys = new MysUser(ltuid)
    await mys.initDB(db)
    return mys
  }

  static async forEach(fn) {
    let dbs = await MysUserDB.findAll()
    for (let db of dbs) {
      let mys = await MysUser.create(db.ltuid, db)
      if (await fn(mys) === false) break
    }
  }

  // 根据uid获取查询MysUser
  static async getByQueryUid(uid, game = "gs", onlySelfCk = false) {
    let servCache = DailyCache.create(uid, game)
    // 查找已经查询过的ltuid || 分配最少查询的ltuid

    // 根据ltuid获取mysUser 封装
    const create = async function (ltuid) {
      if (!ltuid) return false

      let ckUser = await MysUser.create(ltuid)
      if (!ckUser) {
        await servCache.zDel(tables.detail, ltuid)
        return false
      }

      // 若声明只获取自己ck，则判断uid是否为本人所有
      if (onlySelfCk && !ckUser.ownUid(uid, game)) {
        return false
      }

      return ckUser
    }

    // 根据uid检索已查询记录。包括公共CK/自己CK/已查询过
    let ret = await create(await servCache.zKey(tables.detail, uid))
    if (ret) {
      logger.mark(`[米游社查询][uid：${uid}]${logger.green(`[使用已查询ck：${ret.ltuid}]`)}`)
      return ret
    }

    // 若只获取自身ck，则无需走到分配逻辑
    if (onlySelfCk) return false

    // 使用CK池内容，分配次数最少的一个ltuid
    ret = await create(await servCache.zMinKey(tables.detail))
    if (ret) {
      logger.mark(`[米游社查询][uid：${uid}]${logger.green(`[分配查询ck：${ret.ltuid}]`)}`)
      return ret
    }

    return false
  }

  static async eachServ(fn) {
    await MysUtil.eachServ(async serv => {
      await MysUtil.eachGame(async game => {
        let servCache = DailyCache.create(serv, game)
        await fn(servCache, serv, game)
      })
    })
  }

  // 清除当日缓存
  static async clearCache() {
    await MysUser.eachServ(async function (servCache) {
      await servCache.empty(tables.detail)
    })
    let cache = DailyCache.create()
    await cache.empty(tables.uid)
    await cache.empty(tables.ck)
    await cache.empty(tables.qq)
  }

  // 获取用户统计数据
  static async getStatData() {
    let totalCount = {}
    let ret = { servs: {} }
    await MysUser.eachServ(async function (servCache, serv) {
      let data = await servCache.zStat(tables.detail)
      let count = {}
      let list = []
      let query = 0
      const stat = (type, num) => {
        count[type] = num
        totalCount[type] = (totalCount[type] || 0) + num
      }
      lodash.forEach(data, ds => {
        list.push({
          ltuid: ds.value,
          num: ds.score,
        })
        if (ds.score < 30) {
          query += ds.score
        }
      })
      stat("total", list.length)
      stat("normal", lodash.filter(list, ds => ds.num < 29).length)
      stat("disable", lodash.filter(list, ds => ds.num > 30).length)
      stat("query", query)
      stat("last", count.normal * 30 - count.query)
      list = lodash.sortBy(list, ["num", "ltuid"]).reverse()
      ret.servs[serv] = {
        list,
        count,
      }
    })
    ret.count = totalCount
    return ret
  }

  /**
   * 删除失效用户
   * @returns {Promise<number>} 删除用户的个数
   */
  static async delDisable() {
    let count = 0
    await MysUser.eachServ(async function (servCache) {
      let cks = await servCache.zGetDisableKey(tables.detail)
      for (let ck of cks) {
        if (await servCache.zDel(tables.detail, ck, true)) {
          count++
        }
        let ckUser = await MysUser.create(ck)
        if (ckUser) {
          await ckUser.delWithUser()
        }
      }
    })
    return count
  }

  /**
   * 获取ck对应uid列表
   * @param ck 需要获取的ck
   * @param withMsg false:uids / true: {uids, msg}
   * @param force 忽略缓存，强制更新
   * @returns {Promise<{msg: *, uids}>}
   */
  static async getCkUid(ck, withMsg = false, force = false) {
    let ltuid = ""
    let testRet = /ltuid=(\w{0,9})/g.exec(ck)
    if (testRet && testRet[1]) {
      ltuid = testRet[1]
    }
    let uids = []
    let ret = (msg, retUid) => {
      retUid = lodash.map(retUid, (a) => a + "")
      return withMsg ? { msg, uids: retUid } : retUid
    }
    if (!ltuid) {
      return ret("无ltuid", false)
    }

    if (!force) {
      // 此处不使用DailyCache，做长期存储
      uids = await redis.get(`Yz:genshin:mys:ltuid-uids:${ltuid}`)
      if (uids) {
        uids = DailyCache.decodeValue(uids, true)
        if (uids && uids.length > 0) {
          return ret("", uids)
        }
      }
    }

    uids = []
    let res = null
    let msg = "error"
    for (let serv of ["mys", "hoyolab"]) {
      let roleRes = await MysUser.getGameRole(ck, serv)
      if (roleRes?.retcode === 0) {
        res = roleRes
        break
      }
      if (roleRes.retcode * 1 === -100) {
        msg = "该ck已失效，请重新登录获取"
      }
      msg = roleRes.message || "error"
    }
    if (!res) return ret(msg, false)
    if (!res.data.list || res.data.list.length <= 0) {
      return ret("该账号尚未绑定原神或星穹角色", false)
    }

    for (let val of res.data.list) {
      if (/\d{9}/.test(val.game_uid) && val.game_biz == "hk4e_cn") {
        uids.push(val.game_uid + "")
      }
    }
    if (uids.length > 0) {
      await redis.set(`Yz:genshin:mys:ltuid-uids:${ltuid}`, JSON.stringify(uids), { EX: 3600 * 24 * 90 })
      return ret("", uids)
    }
    return ret(msg, false)
  }

  /**
   * 检查CK状态
   * @param ck 需要检查的CK
   * @returns {Promise<boolean|{msg: string, uids: *[], status: number}>}
   */
  static async checkCkStatus(ck) {
    let uids = []
    let err = (msg, status = 2) => {
      msg = msg + "\n请退出米游社并重新登录后，再次获取CK"
      return {
        status,
        msg,
        uids,
      }
    }
    if (!ck) {
      return false
    }

    // 检查绑定UID
    uids = await MysUser.getCkUid(ck, true, true)
    if (!uids.uids || uids.uids.length === 0) {
      return err(uids.msg || "CK失效")
    }
    uids = uids.uids
    let uid = uids[0]
    let mys = new MysApi(uid + "", ck, { log: false })
    // 体力查询
    let noteRet = await mys.getData("dailyNote")
    if (noteRet.retcode !== 0 || lodash.isEmpty(noteRet.data)) {
      let msg = noteRet.message !== "OK" ? noteRet.message : "CK失效"
      return err(`${msg || "CK失效或验证码"}，无法查询体力及角色信息`, 3)
    }

    // 角色查询
    let roleRet = await mys.getData("character")
    if (roleRet.retcode !== 0 || lodash.isEmpty(roleRet.data)) {
      let msg = noteRet.message !== "OK" ? noteRet.message : "CK失效"
      return err(`${msg || "CK失效"}，当前CK仍可查询体力，无法查询角色信息`, 2)
    }

    let detailRet = await mys.getData("detail", { avatar_id: 10000021 })
    if (detailRet.retcode !== 0 || lodash.isEmpty(detailRet.data)) {
      let msg = noteRet.message !== "OK" ? noteRet.message : "CK失效"
      return err(`${msg || "CK失效"}，当前CK仍可查询体力及角色，但无法查询角色详情数据`, 1)
    }
    return {
      uids,
      status: 0,
      msg: "CK状态正常",
    }
  }

  // 不建议使用，为了兼容老数据格式，后续废弃
  getCkInfo(game = "gs") {
    return {
      ck: this.ck,
      uid: this.getUid(game),
      qq: "",
      ltuid: this.ltuid,
    }
  }

  getUidData(uid, game = "gs") {
    game = this.gameKey(game)
    if (!this.hasUid(uid, game)) {
      return false
    }
    return {
      uid,
      type: "ck",
      ltuid: this.ltuid,
      game,
    }
  }

  hasUid(uid, game = "gs") {
    game = this.gameKey(game)
    return this.uids[game].includes(uid + "")
  }

  getUid(game = "gs") {
    return this.getUids(game)[0]
  }

  getUids(game = "gs") {
    let gameKey = this.gameKey(game)
    return this.uids[gameKey] || []
  }

  getUidInfo() {
    let ret = []
    MysUtil.eachGame((game, gameDs) => {
      let uids = this.getUids(game)
      if (uids && uids.length > 0) {
        ret.push(`【${gameDs.name}】:${uids.join(", ")}`)
      }
    })
    return ret.join("\n")
  }

  /**
   * 刷新mysUser的UID列表
   * @returns {Promise<{msg: string, status: number}>}
   */
  async reqMysUid() {
    let err = (msg = "error", status = 1) => {
      return { status, msg }
    }

    let res = null
    let msg = "error"
    for (let serv of ["mys", "hoyolab"]) {
      let roleRes = await this.getGameRole(serv)
      if (roleRes?.retcode === 0) {
        res = roleRes
        if (serv === "hoyolab") {
          this.type = "hoyolab"
        }
        break
      }
      if (roleRes.retcode * 1 === -100) {
        msg = "该ck已失效，请重新登录获取"
      }
      msg = roleRes.message || "error"
    }

    if (!res) return err(msg)
    let playerList = res?.data?.list || []
    playerList = playerList.filter(v =>
      ["hk4e_cn", "hkrpg_cn", "nap_cn", "nap_global", "hk4e_global", "hkrpg_global"].includes(
        v.game_biz,
      ),
    )
    if (!playerList || playerList.length <= 0) {
      return err("该账号尚未绑定原神、星穹或绝区零 角色")
    }

    this.gsUids = []
    this.srUids = []

    /** 米游社默认展示的角色 */
    for (let val of playerList) {
      this.addUid(val.game_uid, this.getGameKey(val.game_biz))
    }
    await this.save()
    return { status: 0, msg: "" }
  }

  // 根据game_biz 判断是哪个游戏
  getGameKey(gameBiz) {
    switch (gameBiz) {
      case "hk4e_cn":
      case "hk4e_global":
        return "gs"
      case "hkrpg_cn":
      case "hkrpg_global":
        return "sr"
      case "nap_global":
      case "nap_cn":
        return "zzz"
      default:
        return "gs"
    }
  }

  static async getGameRole(ck, serv = "mys") {
    let url = {
      mys: "https://api-takumi.mihoyo.com/binding/api/getUserGameRolesByCookie",
      hoyolab: "https://sg-public-api.hoyolab.com/binding/api/getUserGameRolesByCookie",
    }

    let res = await fetch(url[serv], { method: "get", headers: { Cookie: ck } })
    if (!res.ok) return false
    res = await res.json()

    return res
  }

  async getGameRole(serv = "mys") {
    return MysUser.getGameRole(this.ck, serv)
  }

  // 获取米游社通行证id
  static async getUserFullInfo(ck, serv = "mys") {
    let url = {
      mys: "https://bbs-api.mihoyo.com/user/wapi/getUserFullInfo?gids=2",
      hoyolab: "",
    }
    let res = await fetch(url[serv], {
      method: "get",
      headers: {
        Cookie: ck,
        Accept: "application/json, text/plain, */*",
        Connection: "keep-alive",
        Host: "bbs-api.mihoyo.com",
        Origin: "https://m.bbs.mihoyo.com",
        Referer: "https://m.bbs.mihoyo.com/",
      },
    })
    if (!res.ok) return res
    res = await res.json()
    return res
  }

  async getUserFullInfo(serv = "mys") {
    return MysUser.getUserFullInfo(this.ck, serv)
  }

  getCache(game = "gs") {
    if (!this.cache) {
      this.cache = {}
    }
    const { cache } = this
    if (game !== "config") {
      game = this.gameKey(game)
    }
    if (!cache[game]) {
      cache[game] = DailyCache.create(this.type, game)
    }
    return cache[game]
  }

  // 初始化数据
  async initDB(db = false) {
    if (this.db && !db) {
      return
    }
    db = db && db !== true ? db : await MysUserDB.find(this.ltuid, true)
    this.db = db
    this.setCkData(db)
  }

  // 设置ck数据
  setCkData(data = {}) {
    this.ck = data.ck || this.ck || ""
    this.type = data.type || this.type || "mys"
    this.device = data.device || this.device || MysUtil.getDeviceGuid()
    this.stoken = data.stoken || this.stoken || ""
    this.uids = this.uids || {}
    let self = this
    MysUtil.eachGame(game => {
      self.uids[game] = data?.uids?.[game] || self.uids[game] || []
    })
  }

  async save() {
    await this.db.saveDB(this)
  }

  /**
   * 刷新ck:用 stoken 换新 cookie_token 并更新自身 ck
   * stoken 来源:优先 MysUserDB.stoken 存档(扫码登录写入),其次从当前 ck 解析
   * @returns {Promise<{ok: boolean, msg: string}>} ok=true 已更新并保存
   */
  async refreshCk() {
    if (!this.ltuid) return { ok: false, msg: "无ltuid" }

    // 读取 stoken cookie 串
    let stokenCookie = ""
    try {
      const mysDb = await MysUserDB.find(Number(this.ltuid))
      if (mysDb?.stoken) stokenCookie = mysDb.stoken
    } catch (err) {
      logger.error(`[刷新ck] 读取stoken存档异常 ltuid:${this.ltuid}`, err)
    }
    if (!stokenCookie && (this.stoken || this.ck)) {
      let param = {}
      String(this.stoken || this.ck).split(";").forEach((v) => {
        let tmp = lodash.trim(v).replace("=", "~").split("~")
        param[tmp[0]] = tmp[1]
      })
      if (param.stoken || param.stoken_v2) {
        stokenCookie = `stoken=${param.stoken || param.stoken_v2};stuid=${param.stuid || this.ltuid};mid=${param.mid || ""}`
      }
    }
    if (!stokenCookie) return { ok: false, msg: "无stoken,无法刷新" }

    let sParam = {}
    stokenCookie.split(";").forEach((v) => {
      let tmp = lodash.trim(v).replace("=", "~").split("~")
      sParam[tmp[0]] = tmp[1]
    })
    let stoken = sParam.stoken
    let stuid = sParam.stuid || this.ltuid
    let mid = sParam.mid || ""

    // v2 票据换票必须携带 mid
    if (stoken.startsWith("v2_") && !mid) {
      return { ok: false, msg: "缺少 mid，无法刷新 v2 票据" }
    }

    // stoken 换 ltoken_v2 / cookie_token_v2
    const ltRes = await exchangeToken(stoken, mid, 2)
    logger.mark(`[刷新ck] 换 ltoken_v2 ltuid:${this.ltuid} retcode:${ltRes?.retcode}`)
    const ltoken = ltRes?.data?.token?.token
    if (Number(ltRes?.retcode) !== 0 || !ltoken) {
      return { ok: false, msg: ltRes?.message || "换取 ltoken_v2 失败" }
    }

    const ctRes = await exchangeToken(stoken, mid, 4)
    logger.mark(`[刷新ck] 换 cookie_token_v2 ltuid:${this.ltuid} retcode:${ctRes?.retcode}`)
    const cookieToken = ctRes?.data?.token?.token
    if (Number(ctRes?.retcode) !== 0 || !cookieToken) {
      return { ok: false, msg: ctRes?.message || "换取 cookie_token_v2 失败" }
    }

    // 拼新 ck 并更新（v2 字段 + 老 ltoken，与扫码登录一致）
    let ck = [
      `ltoken=${ltoken}`,
      `account_mid_v2=${mid}`,
      `cookie_token_v2=${cookieToken}`,
      `ltoken_v2=${ltoken}`,
      `ltmid_v2=${mid}`,
      `stoken=${stoken}`,
      `stuid=${stuid}`,
    ].filter(Boolean).join(";")
    this.setCkData({ ck, stoken: stokenCookie })
    await this.save()
    return { ok: true, msg: `ltuid:${this.ltuid} 刷新成功` }
  }

  // 为当前MysUser绑定uid
  addUid(uid, game = "gs") {
    if (lodash.isPlainObject(uid)) {
      // 兼容 {gs:[uid], sr:[uid]} 格式（从喵喵数据库迁移的数据）
      lodash.forEach(uid, (uids, g) => {
        this.addUid(uids, g);
      });
      return true;
    }
    if (lodash.isArray(uid)) {
      for (let u of uid) {
        this.addUid(u, game)
      }
      return true
    }
    uid = "" + uid
    if (/\d{8,10}/.test(uid)) {
      let gameKey = this.gameKey(game)
      let uids = this.uids[gameKey]
      if (!uids.includes(uid)) {
        uids.push(uid)
      }
    }
    return true
  }

  hasGame(game = "gs") {
    game = this.gameKey(game)
    return this.uids[game]?.length > 0
  }

  // 初始化当前MysUser缓存记录
  async initCache() {
    if (!this.ltuid || !this.ck) {
      return
    }
    let self = this
    await MysUtil.eachGame(async game => {
      let uids = self.uids[game]
      await this.addQueryUid(uids, game)
      let cache = self.getCache(game)
      let cacheSearchList = await cache.get(tables.del, this.ltuid, true)
      // 这里不直接插入，只插入当前查询记录中没有的值
      if (cacheSearchList && cacheSearchList.length > 0) {
        for (let searchedUid of cacheSearchList) {
          // 检查对应uid是否有新的查询记录
          if (!(await this.getQueryLtuid(searchedUid, game))) {
            await this.addQueryUid(searchedUid, game)
          }
        }
      }
    })
    return true
  }

  async disable(game = "gs") {
    let cache = this.getCache(game)
    await cache.zDel(tables.detail, this.ltuid)
    logger.mark(`[标记无效ck][game:${game}, ltuid:${this.ltuid}`)
  }

  /**
   * 删除缓存, 供User解绑CK时调用
   * @returns {Promise<boolean>}
   */
  async del() {
    // TODO 检查一ltuid多绑定的情况
    // 将查询过的uid缓存起来，以备后续重新绑定时恢复
    let self = this
    await MysUtil.eachGame(async game => {
      let uids = await this.getQueryUids(game)
      let cache = self.getCache(game)
      await cache.set(tables.del, uids)
      // 标记ltuid为失效
      await cache.zDel(tables.detail, this.ltuid)
    })
    await self.db.destroy()
    self._delCache()
    logger.mark(`[删除失效ck][ltuid:${this.ltuid}]`)
  }

  // 删除MysUser用户记录，会反向删除User中的记录及绑定关系
  async delWithUser(game = "gs") {
    // 查找用户
    let cache = this.getCache(game)
    let qqArr = await cache.kGet(tables.qq, this.ltuid, true)
    if (qqArr && qqArr.length > 0) {
      for (let qq of qqArr) {
        let user = await NoteUser.create(qq)
        if (user) {
          // 调用user删除ck
          await user.delCk(this.ltuid, false)
        }
      }
    }
    await this.del()
  }

  // 为当前用户添加uid查询记录
  async addQueryUid(uid, game = "gs") {
    if (lodash.isArray(uid)) {
      for (let u of uid) {
        await this.addQueryUid(u, game)
      }
      return
    }
    if (uid) {
      let cache = this.getCache(game)
      await cache.zAdd(tables.detail, this.ltuid, uid)
    }
  }

  // 获取当前用户已查询uid列表
  async getQueryUids(game = "gs") {
    let cache = this.getCache(game)
    return await cache.zList(tables.detail, this.ltuid)
  }

  // 根据uid获取查询ltuid
  async getQueryLtuid(uid, game = "gs") {
    let cache = this.getCache(game)
    return await cache.zKey(tables.detail, uid)
  }

  // 检查指定uid是否为当前MysUser所有
  ownUid(uid, game = "gs") {
    if (!uid) {
      return false
    }
    let gameKey = this.gameKey(game)
    let uids = this.uids[gameKey]
    return uids.includes(uid + "")
  }
}