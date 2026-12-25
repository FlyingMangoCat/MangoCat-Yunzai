import plugin from "../../lib/plugins/plugin.js";
import cfg from "../../lib/config/config.js";
import { buildItems, readValue, writeValue, toText } from "./settingsItems.js";
import { buildSwitchCard } from "./settingsRender.js";

/**
 * #设置 群内配置指令
 *
 * 与面板共用同一套配置读写（configStore 的 Document API 定点回写 + 写入锁），
 * 是面板之外的第二入口：群里随手改单项配置，不必开面板找文件。
 *
 * 安全边界：
 * - 全部指令仅主人可用（permission: master，框架层过滤）
 * - 敏感项（密码/令牌/cookie/黑白名单/主人QQ）群内一律不读取不回显，
 *   只引导走面板或配置文件，避免黑名单成员、主人QQ号在群里泄露
 * - 不提供任何"设置主人"类指令：主人变更属最高敏感操作，只走面板/配置文件
 *
 * 交互形态：
 * - 主菜单、文字类配置：直接发文字（信息承载大、一眼扫完）
 * - 开关类配置：渲染成卡片图（开关状态看图比看文字直观）
 */
export class settings extends plugin {
  constructor() {
    super({
      name: "群内设置",
      dsc: "#设置 群内配置管理（仅主人）",
      event: "message",
      priority: 3000,
      rule: [
        {
          reg: "^#设置$",
          fnc: "menu",
          permission: "master",
        },
        {
          reg: "^#设置面板$",
          fnc: "panelHint",
          permission: "master",
        },
        {
          reg: "^#设置\\s+(\\S+)$",
          fnc: "showItem",
          permission: "master",
        },
        {
          reg: "^#设置\\s+(\\S+)\\s+(开|关|开启|关闭|on|off|true|false)$",
          fnc: "toggleItem",
          permission: "master",
        },
        {
          reg: "^#设置\\s+(\\S+)\\s+(.+)$",
          fnc: "setItem",
          permission: "master",
        },
      ],
    });
  }

  /** 主菜单：按敏感度分层列出可配置项 */
  async menu() {
    const items = buildItems();
    const low = items.filter((i) => !i.sensitive);
    const high = items.filter((i) => i.sensitive);

    let msg = `【#设置】可配置项（仅主人）\n\n`;
    for (const group of this.groupOrder()) {
      const groupItems = low.filter((i) => i.group === group);
      if (!groupItems.length) continue;
      msg += `◆ ${this.groupLabel(group)}\n`;
      for (const i of groupItems) {
        msg += `  #设置 ${i.cmd}        ${i.title}\n`;
      }
      msg += `\n`;
    }
    msg += `高敏感项不在群内显示（黑白名单/主人QQ/密码等），请走管理面板或配置文件。\n`;
    msg += `用法：#设置 项名 查看当前值；#设置 项名 新值 修改；开关项用 #设置 项名 开/关`;
    await this.reply(msg);
  }

  /** 面板入口提示：解决"不知道面板怎么进" */
  async panelHint() {
    const port = cfg.server?.port || 25527;
    await this.reply(
      `管理面板：http://localhost:${port}（首次进入按提示设置密码）\n` +
        `云服务器部署请把 localhost 换成本机公网 IP，并在安全组放行 ${port} 端口`,
    );
  }

  /** 查看单项当前值（敏感项拒绝回显） */
  async showItem() {
    const item = this.matchItem();
    if (!item) return this.replyUnknown();
    if (item.sensitive) return this.replySensitive(item);

    const value = readValue(item);
    await this.reply(`${item.title}（${item.cmd}）\n当前值：${toText(item, value)}\n\n修改：#设置 ${item.cmd} 新值`);
  }

  /** 开关类切换：开/关 */
  async toggleItem() {
    const item = this.matchItem();
    if (!item) return this.replyUnknown();
    if (item.sensitive) return this.replySensitive(item);
    if (item.type !== "switch") {
      return this.reply(`「${item.title}」不是开关项，请用：#设置 ${item.cmd} 新值`);
    }

    const on = /^(开|开启|on|true)$/i.test(this.arg(2));
    const ret = writeValue(item, on);
    if (!ret.ok) return this.reply(`修改失败：${ret.message}`);

    // 开关状态渲染成卡片图（照 liulian 开关写法，看图比看文字直观）
    await this.renderSwitchCard(item, on);
  }

  /** 文字/数值/枚举类设置值 */
  async setItem() {
    const item = this.matchItem();
    if (!item) return this.replyUnknown();
    if (item.sensitive) return this.replySensitive(item);

    const raw = this.argJoin(2);
    const ret = writeValue(item, raw);
    if (!ret.ok) return this.reply(`修改失败：${ret.message}`);

    const value = readValue(item);
    await this.reply(`已修改「${item.title}」\n当前值：${toText(item, value)}`);
  }

  /* ---------------- 内部辅助 ---------------- */

  groupOrder() {
    return ["基础", "登录", "群组", "更新", "安全"];
  }

  groupLabel(group) {
    return { 基础: "基础设置", 登录: "登录与账号", 群组: "群组设置", 更新: "更新器", 安全: "安全守卫" }[group] || group;
  }

  /** 从消息里取第 n 个空白分隔参数（1 基） */
  arg(n) {
    return String(this.e.msg || "").trim().split(/\s+/)[n] || "";
  }

  /** 从第 n 个参数起拼接剩余（值里可含空格） */
  argJoin(n) {
    const parts = String(this.e.msg || "").trim().split(/\s+/);
    return parts.slice(n).join(" ");
  }

  /** 按命令名匹配可配置项（大小写不敏感） */
  matchItem() {
    const cmd = this.arg(1).toLowerCase();
    if (!cmd) return null;
    return buildItems().find((i) => i.cmd.toLowerCase() === cmd) || null;
  }

  replyUnknown() {
    this.reply(`未找到该配置项，发送 #设置 查看全部可配置项`);
  }

  /** 敏感项群内一律拒绝：不读取、不回显、不修改，只引导走面板/文件 */
  replySensitive(item) {
    this.reply(
      `「${item.title}」属敏感配置，不在群内操作。\n` +
        `请通过管理面板（#设置面板 查看入口）或配置文件修改，避免在群里泄露。`,
    );
  }

  /** 开关卡片渲染：失败时降级为文字回执，不阻断修改结果 */
  async renderSwitchCard(item, on) {
    try {
      const card = await buildSwitchCard(this.e, item, on);
      if (card) return;
    } catch (err) {
      logger.debug(`[设置] 开关卡片渲染失败，降级文字回执：${err?.message || err}`);
    }
    await this.reply(`已${on ? "开启" : "关闭"}「${item.title}」`);
  }
}
