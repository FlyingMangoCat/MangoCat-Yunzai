import fs from "node:fs";
import plugin from "../../lib/plugins/plugin.js";
import cfg from "../../lib/config/config.js";
import { loadPermissions, levelsOf } from "../../lib/config/tieredPermissions.js";
import { buildItems, readValue, writeValue, toText } from "./settingsItems.js";
import { buildSwitchCard } from "./settingsRender.js";

/**
 * #设置 群内配置指令
 *
 * 与面板共用同一套配置读写（configStore 的 Document API 定点回写 + 写入锁），
 * 是面板之外的第二入口：群里随手改单项配置，不必开面板找文件。
 *
 * 安全边界：
 * - 读操作（菜单/查看）走 config.read 功能域，写操作走 config.write 功能域；
 *   分级权限默认关闭时仅主人满足，开启后按 permissions.yaml 级别授权
 * - 面板提示与权限管理仅主人（permission: master，框架层过滤）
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
          // 菜单只读，分级开启后授权 config.read 的级别可用
          reg: "^#设置$",
          fnc: "menu",
          feature: "config.read",
        },
        {
          reg: "^#设置面板$",
          fnc: "panelHint",
          permission: "master",
        },
        {
          reg: "^#设置\\s+(\\S+)$",
          fnc: "showItem",
          feature: "config.read",
        },
        {
          // 修改配置属写操作，分级开启后需授权 config.write
          reg: "^#设置\\s+(\\S+)\\s+(开|关|开启|关闭|on|off|true|false)$",
          fnc: "toggleItem",
          feature: "config.write",
        },
        {
          reg: "^#设置\\s+(\\S+)\\s+(.+)$",
          fnc: "setItem",
          feature: "config.write",
        },
        {
          // 权限管理仅主人：级别配置属最高敏感操作，不开放给任何分级
          reg: "^#权限(?:列表|审计)?$",
          fnc: "permList",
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

  /** 分级权限概览与审计查询（仅主人）：级别配置属最高敏感操作，只此入口可查 */
  async permList() {
    const state = loadPermissions();
    let msg = `【分级权限】状态：${state.enable ? "已开启" : "未开启（仅主人可操作）"}\n\n`;

    if (!state.enable) {
      msg += `开启分级后，主人之下可配置功能级别（每级声明可用功能域与成员）。\n`;
      msg += `级别配置请编辑 config/config/permissions.yaml（结构见 config/default_config/permissions.yaml 注释）。\n`;
      msg += `主人（masterQQ）是顶级权限，不可降级，无需配置。`;
      await this.reply(msg);
      return;
    }

    if (!state.levels.length) {
      msg += `当前未配置任何级别。`;
      await this.reply(msg);
      return;
    }

    for (const level of state.levels) {
      // members 已含强制并入的主人，展示时剔除只列受权成员
      const members = level.members.filter((m) => !state.masterIds.includes(m));
      msg += `◆ ${level.name}（${level.id}）\n`;
      msg += `  成员：${members.length ? members.join("、") : "无（仅群身份授权）"}\n`;
      msg += `  功能域：${level.features.join("、")}\n`;
      if (level.allow.length) msg += `  群身份：${level.allow.join("、")}\n`;
      msg += `\n`;
    }

    // 最近审计（级别变更记录）
    const audit = this.readPermAudit(5);
    if (audit.length) {
      msg += `最近级别变更记录：\n`;
      for (const line of audit) msg += `  ${line}\n`;
    }
    await this.reply(msg);
  }

  /** 读最近的分级权限审计记录（data/panel/audit.log 尾部） */
  readPermAudit(limit) {
    try {
      const file = "data/panel/audit.log";
      if (!fs.existsSync(file)) return [];
      const lines = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
      return lines
        .filter((line) => {
          try {
            return JSON.parse(line).action === "permissions";
          } catch {
            return false;
          }
        })
        .slice(-limit)
        .map((line) => {
          const item = JSON.parse(line);
          const time = String(item.t || "").replace("T", " ").slice(0, 19);
          return `[${time}] ${item.target || ""} ${item.result || ""}${item.operator ? `（操作人 ${item.operator}）` : ""}`;
        });
    } catch {
      return [];
    }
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
