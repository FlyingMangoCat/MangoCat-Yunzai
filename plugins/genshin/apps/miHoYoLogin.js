import plugin from "../../../lib/plugins/plugin.js";
import QR from "qrcode";
import lodash from "lodash";
import crypto from "node:crypto";
import fetch from "node-fetch";
import User from "../model/user.js";
import MysUser from "../model/mys/MysUser.js";
import { MysUserDB } from "../model/db/index.js";

// 扫码登录 API 端点（米哈游 App 通道）
const API_CREATE = "https://passport-api.mihoyo.com/account/ma-cn-passport/app/createQRLogin";
const API_QUERY = "https://passport-api.mihoyo.com/account/ma-cn-passport/app/queryQRLoginStatus";
// stoken 换票接口（dst_token_type: 2=ltoken_v2 / 4=cookie_token_v2）
// 老的 getLTokenBySToken / getCookieAccountInfoBySToken 已废弃，固定返回 -464
const API_EXCHANGE = "https://passport-api.mihoyo.com/account/ma-cn-session/app/exchange";
const EXCHANGE_APP_VERSION = "2.106.2";
const EXCHANGE_PASSPORT_VERSION = "2.44.0";

// 公钥（用于加密 login_ticket 密码等字段）
const publicKey = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDDvekdPMHN3AYhm/vktJT+YJr7cI5DcsNKqdsx5DZX0gDuWFuIjzdwButrIYPNmRJ1G8ybDIF7oDW2ePpm5sMbL9zs
9ExXCdvqrn51qELbqj0XxtMTIpaCHFSI50PfPpTFV9Xt/hmyVwokoOXFlAEgCn+Q
CgGs52bFoYMtyi+xEQIDAQAB
-----END PUBLIC KEY-----`;

function randomString(n) {
  return lodash
    .sampleSize(
      "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
      n,
    )
    .join("");
}

function encryptData(data) {
  return crypto
    .publicEncrypt(
      {
        key: publicKey,
        padding: crypto.constants.RSA_PKCS1_PADDING,
      },
      data,
    )
    .toString("base64");
}

function md5(data) {
  return crypto.createHash("md5").update(data).digest("hex");
}

function ds(data) {
  const t = Math.floor(Date.now() / 1000);
  const r = randomString(6);
  const h = md5(`salt=JwYDpKvLj6MrMqqYU6jTKF17KNO2PXoS&t=${t}&r=${r}&b=${data}&q=`);
  return `${t},${r},${h}`;
}

// HYPContainer 请求头（米哈游官方启动器通道）
function appRequest(url, { data, device_id }) {
  return fetch(url, {
    method: "post",
    body: data ? JSON.stringify(data) : "{}",
    headers: {
      "User-Agent": "HYPContainer/1.3.3.182",
      "x-rpc-app_id": "ddxf5dufpuyo",
      "x-rpc-client_type": "3",
      "x-rpc-device_id": device_id,
      "Content-Type": "application/json",
    },
  });
}

// 换票请求的设备指纹（模块级固定，同一次会话保持一致）
const EXCHANGE_DEVICE_ID = randomString(32).toUpperCase();
const EXCHANGE_LIFECYCLE_ID = crypto.randomBytes(5).toString("hex");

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
  });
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
    });
    return await res.json();
  } catch (err) {
    logger.error("[扫码登录] exchange 请求异常:", err);
    return null;
  }
}

// 进行中的扫码会话，按 user_id 索引
const Running = {};

export class miHoYoLogin extends plugin {
  constructor() {
    super({
      name: "米哈游扫码登录",
      dsc: "扫码登录米哈游账号，自动绑定ck和stoken",
      event: "message",
      priority: -114514,
      rule: [
        {
          reg: "^#?扫码登录(终止)?$",
          fnc: "qrLogin",
        },
        {
          reg: "^#?扫码终止$",
          fnc: "qrTerminate",
        },
      ],
    });
  }

  /** 终止进行中的扫码登录 */
  qrTerminate() {
    if (Running[this.e.user_id]) {
      delete Running[this.e.user_id];
      this.reply("已终止扫码登录", true);
    } else {
      this.reply("当前没有进行中的扫码登录", true);
    }
    return true;
  }

  /** 扫码登录主入口 */
  async qrLogin() {
    const terminate = this.e.msg.includes("终止");

    // 终止当前登录
    if (terminate && Running[this.e.user_id]) {
      delete Running[this.e.user_id];
      return this.reply("已终止扫码登录", true);
    }

    // 已有进行中的登录
    if (Running[this.e.user_id]) {
      return this.reply(
        [
          "已有进行中的扫码登录",
          segment.button([{ text: "扫码终止", callback: "#扫码终止" }]),
        ],
        true,
      );
    }

    Running[this.e.user_id] = true;

    // 生成二维码
    const device_id = randomString(16);
    let res, ticket;
    try {
      res = await appRequest(API_CREATE, { device_id });
      res = await res.json();
      logger.mark(`[扫码登录] 创建二维码: ${JSON.stringify(res)}`);

      if (res.retcode !== 0) {
        delete Running[this.e.user_id];
        return this.reply(`创建二维码失败: ${res.message || "unknown"}`, true);
      }

      const url = res.data.url;
      ticket = res.data.ticket;
      const img = segment.image(
        (await QR.toDataURL(url)).replace("data:image/png;base64,", "base64://"),
      );

      this.reply(
        [
          "请使用米游社 App 扫码登录",
          img,
          segment.button([{ text: "扫码终止", callback: "#扫码终止" }]),
        ],
        true,
        { recallMsg: 60 },
      );
    } catch (err) {
      logger.error("[扫码登录] 创建二维码异常:", err);
      delete Running[this.e.user_id];
      return this.reply("创建二维码失败，请查看日志", true);
    }

    // 轮询扫码状态
    let scanned = false;
    let finalRes = null;
    for (let n = 1; n < 60; n++) {
      await new Promise((r) => setTimeout(r, 5000));

      if (Running[this.e.user_id] === false) {
        return this.reply(
          [
            "扫码登录已终止",
            segment.button([{ text: "扫码登录", callback: "#扫码登录" }]),
          ],
          true,
        );
      }

      try {
        res = await appRequest(API_QUERY, {
          device_id,
          data: { ticket },
        });
        res = await res.json();

        if (res.retcode !== 0) {
          delete Running[this.e.user_id];
          return this.reply(
            [
              "二维码已过期，请重新扫码登录",
              segment.button([{ text: "扫码登录", callback: "#扫码登录" }]),
            ],
            true,
          );
        }

        // 已扫描待确认
        if (res.data.status === "Scanned" && !scanned) {
          scanned = true;
          this.reply(
            [
              "二维码已扫描，请在米游社 App 中确认登录",
              segment.button([{ text: "扫码终止", callback: "#扫码终止" }]),
            ],
            true,
            { recallMsg: 60 },
          );
        }

        // 已确认，登录成功
        if (res.data.status === "Confirmed") {
          finalRes = res;
          logger.mark(`[扫码登录] 确认登录成功: ${JSON.stringify(res)}`);
          break;
        }
      } catch (err) {
        logger.error("[扫码登录] 轮询状态异常:", err);
      }
    }

    delete Running[this.e.user_id];

    if (!finalRes) {
      return this.reply(
        [
          "扫码登录超时，请重新发起",
          segment.button([{ text: "扫码登录", callback: "#扫码登录" }]),
        ],
        true,
      );
    }

    // 解析扫码结果，提取 stoken / ltuid / mid
    const userInfo = finalRes.data.user_info;
    const tokens = finalRes.data.tokens;

    if (!userInfo || !tokens || !tokens.length) {
      return this.reply("扫码登录返回数据不完整，请重试", true);
    }

    const uid = userInfo.aid || userInfo.uid || userInfo.account_id;
    const mid = userInfo.mid;
    const stokenItem =
      tokens.find((i) => i.name === "stoken" || i.name === "stoken_v2") ||
      tokens[0];
    const stoken = stokenItem.token;

    if (!uid || !stoken || !mid) {
      return this.reply("扫码登录缺少必要字段(uid/stoken/mid)", true);
    }

    logger.mark(
      `[扫码登录] 提取完成 uid:${uid} mid:${mid} stoken:${stoken.slice(0, 8)}...`,
    );

    // v2 票据换票必须携带 mid
    if (stoken.startsWith("v2_") && !mid) {
      return this.reply("扫码登录缺少必要字段(mid)，请重试 #扫码登录", true);
    }

    // stoken 换 ltoken_v2 / cookie_token_v2
    const ltRes = await exchangeToken(stoken, mid, 2);
    logger.mark(`[扫码登录] 换 ltoken_v2: ${JSON.stringify(ltRes)}`);
    const ltoken = ltRes?.data?.token?.token;
    if (Number(ltRes?.retcode) !== 0 || !ltoken) {
      delete Running[this.e.user_id];
      return this.reply(
        [
          "换取登录票据失败，请查看日志后重试 #扫码登录",
          segment.button([{ text: "扫码登录", callback: "#扫码登录" }]),
        ],
        true,
      );
    }

    const ctRes = await exchangeToken(stoken, mid, 4);
    logger.mark(`[扫码登录] 换 cookie_token_v2: ${JSON.stringify(ctRes)}`);
    const cookieToken = ctRes?.data?.token?.token;
    if (Number(ctRes?.retcode) !== 0 || !cookieToken) {
      delete Running[this.e.user_id];
      return this.reply(
        [
          "换取登录票据失败，请查看日志后重试 #扫码登录",
          segment.button([{ text: "扫码登录", callback: "#扫码登录" }]),
        ],
        true,
      );
    }

    // 拼接 MangoCat bing() 的 v2 分支能识别的 ck 字符串
    // account_mid_v2 为 v2 绑定必带字段，缺失会被判绑定失败
    // 格式: ltoken=xxx;account_mid_v2=xxx;cookie_token_v2=xxx;ltoken_v2=xxx;ltmid_v2=xxx;[login_ticket=xxx;][stoken=xxx;stuid=xxx;]
    const ckParts = [
      `ltoken=${ltoken}`,
      `account_mid_v2=${mid}`,
      `cookie_token_v2=${cookieToken}`,
      `ltoken_v2=${ltoken}`,
      `ltmid_v2=${mid}`,
    ];
    if (finalRes.data.login_ticket) {
      ckParts.push(`login_ticket=${finalRes.data.login_ticket}`);
    }
    ckParts.push(`stoken=${stoken}`, `stuid=${uid}`);
    const ckStr = ckParts.join(";");

    // 把 ck 挂到 e 上，调 User.bing() 走 MangoCat 原生绑定流程
    this.e.ck = ckStr;
    const user = new User(this.e);
    try {
      await user.bing();
    } catch (err) {
      logger.error("[扫码登录] 调用 User.bing() 异常:", err);
      return this.reply("绑定流程异常，请查看日志", true);
    }

    // stoken 单独写入 MysUserDB.stoken 字段
    try {
      const mysDb = await MysUserDB.find(Number(uid), true);
      if (mysDb) {
        mysDb.stoken = `stoken=${stoken};stuid=${uid};mid=${mid}`;
        await mysDb.save();
        logger.mark(`[扫码登录] stoken 已写入 MysUserDB ltuid:${uid}`);
      }
    } catch (err) {
      logger.error("[扫码登录] 写入 stoken 字段异常:", err);
    }

    // 同步更新 MysUser 实例的 stoken 字段（供 gachaLog 等运行时读取）
    try {
      const mys = await MysUser.create(uid);
      if (mys) {
        mys.stoken = `stoken=${stoken};stuid=${uid};mid=${mid}`;
        await mys.save();
        logger.mark(`[扫码登录] MysUser 实例 stoken 已更新 ltuid:${uid}`);
      }
    } catch (err) {
      logger.error("[扫码登录] 更新 MysUser 实例 stoken 异常:", err);
    }

    return true;
  }
}
