import plugin from "../../lib/plugins/plugin.js";
import common from "../../lib/common/common.js";
import fs from "node:fs";
import path from "node:path";
import moment from "moment";

/** 读取日志文件尾部指定行数，支持按等级过滤（ERROR/FATAL/WARN） */
function readLogTail(file, level, limit) {
  try {
    const stat = fs.statSync(file);
    const size = stat.size;
    const readSize = Math.min(size, 512 * 1024);
    const fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(readSize);
    fs.readSync(fd, buffer, 0, readSize, size - readSize);
    fs.closeSync(fd);
    let text = buffer.toString("utf8");
    // 截断点可能落在行中间，丢掉首个不完整行
    if (readSize < size) text = text.slice(text.indexOf("\n") + 1);

    let lines = text.split(/\r?\n/).filter(Boolean);
    if (level) {
      const levelRe = level === "error" ? /\[(?:ERRO|FATA)\]/i : /\[WARN\]/i;
      lines = lines.filter((line) => levelRe.test(line));
    }
    // 去除 ANSI 颜色码与多余空行，反转后取尾部 limit 行
    lines = lines.map((v) => v.replace(/\x1b[[0-9;]*m/g, "").replace(/\r|\n/g, "")).filter(Boolean).reverse();
    return lines.slice(0, limit);
  } catch {
    return [];
  }
}

export class sendLog extends plugin {
  constructor() {
    super({
      name: "发送日志",
      dsc: "查看运行/错误/警告日志",
      event: "message",
      rule: [
        {
          reg: "^#(运行|错误|警告)*日志[0-9]*(.*)",
          fnc: "sendLog",
          permission: "master",
        },
      ],
    });

    this.defaultLineNum = 100;
    this.maxLineNum = 800;
  }

  async sendLog() {
    const msg = this.e.msg;

    // 解析：数字在前是关键词（#404日志），数字在后是条数（#日志200）
    let lineNum = this.defaultLineNum;
    let keyWord = "";

    // 先尝试匹配 "#数字日志" 格式（数字在前，作为关键词）
    const keywordFirst = msg.match(/^#(\d+)(?:运行|错误|警告)?日志/);
    if (keywordFirst) {
      keyWord = keywordFirst[1];
    } else {
      // 数字在后，作为条数（#日志200 / #错误日志50）
      const numMatch = msg.match(/\d+(?!日志)/);
      if (numMatch) {
        lineNum = Math.min(Number(numMatch[0]), this.maxLineNum);
        // 关键词是去掉命令前缀和数字后的剩余部分
        keyWord = msg.replace(/^#(?:运行|错误|警告)?日志/, "").replace(/\d+/g, "").trim();
      } else {
        keyWord = msg.replace(/^#(?:运行|错误|警告)?日志/, "").trim();
      }
    }

    // 确定日志类型与文件
    let type = "运行";
    let logFile = "";
    let level = "";

    if (msg.includes("错误")) {
      type = "错误";
      logFile = "./logs/error.log";
      level = "error";
    } else if (msg.includes("警告")) {
      type = "警告";
      logFile = `./logs/command.${moment().format("YYYY-MM-DD")}.log`;
      level = "warn";
    } else {
      type = "运行";
      logFile = `./logs/command.${moment().format("YYYY-MM-DD")}.log`;
    }

    // 读取日志
    let log = readLogTail(logFile, level, lineNum);

    // 关键词过滤
    if (keyWord) {
      log = log.filter((line) => line.includes(keyWord)).slice(0, this.maxLineNum);
      if (!log.length) {
        await this.reply(`暂无包含关键词「${keyWord}」的${type}日志`);
        return;
      }
    }

    if (!log.length) {
      await this.reply(`暂无${type}日志`);
      return;
    }

    // 分片发送：每片 ≤3500 字且 ≤90 条
    const chunks = common.chunkForward(log, { maxChars: 3500, maxCount: 90 });
    const title = `最近${log.length}条${type}日志`;

    for (let i = 0; i < chunks.length; i++) {
      const chunkTitle = chunks.length > 1 ? `${title} (${i + 1}/${chunks.length})` : title;
      const forwardMsg = await this.makeForwardMsg(chunkTitle, chunks[i]);
      await this.reply(forwardMsg);
      // 多片时延迟避免刷屏：500ms 基础 + 0-100ms + 10-50ms 随机抖动
      if (i < chunks.length - 1) {
        const base = 500;
        const jitter1 = Math.floor(Math.random() * 101); // 0-100
        const jitter2 = Math.floor(Math.random() * 41) + 10; // 10-50
        await new Promise((r) => setTimeout(r, base + jitter1 + jitter2));
      }
    }
  }

  async makeForwardMsg(title, msg) {
    let nickname = this.e.bot?.nickname ?? Bot.nickname;
    if (this.e.isGroup) {
      let info = await this.e.bot.getGroupMemberInfo(this.e.group_id, this.e.self_id);
      nickname = info.card ?? info.nickname;
    }
    let userInfo = {
      user_id: this.e.self_id,
      nickname,
    };

    let forwardMsg = [
      {
        ...userInfo,
        message: title,
      },
      {
        ...userInfo,
        message: msg,
      },
    ];

    /** 制作转发内容 */
    if (this.e.isGroup) {
      forwardMsg = await this.e.group.makeForwardMsg(forwardMsg);
    } else {
      forwardMsg = await this.e.friend.makeForwardMsg(forwardMsg);
    }

    /** 处理描述 */
    if (typeof forwardMsg.data === "string") {
      forwardMsg.data = forwardMsg.data
        .replace(/\n/g, "")
        .replace(/<title color="#777777" size="26">(.+?)<\/title>/g, "___")
        .replace(/___+/, `<title color="#777777" size="26">${title}</title>`);
    } else if (forwardMsg.data && typeof forwardMsg.data === "object") {
      forwardMsg.data.desc = title;
      forwardMsg.data.prompt = title;
      if (forwardMsg.data.meta?.detail?.summary) {
        forwardMsg.data.meta.detail.summary = title;
      }
    }

    return forwardMsg;
  }
}