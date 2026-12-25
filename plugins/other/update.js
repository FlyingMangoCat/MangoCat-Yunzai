import plugin from "../../lib/plugins/plugin.js";
import { createRequire } from "module";
import lodash from "lodash";
import fs from "node:fs";
import { Restart } from "./restart.js";
import common from "../../lib/common/common.js";
import cfg from "../../lib/config/config.js";
import { ensureRemoteUsable, candidatesFromLedger } from "../../lib/tools/gitSource.js";

const require = createRequire(import.meta.url);
const { exec, execSync } = require("child_process");

let uping = false;

/**
 * 可再生锁文件名单：本地 pnpm/npm 安装会重写这些文件造成漂移，
 * 与远端依赖提交撞车是更新流程最常见的 stash pop 冲突来源；
 * 冲突时取更新后版本丢弃本地漂移，重新安装即可再生
 */
const LOCK_FILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "npm-shrinkwrap.json"];

/**
 * pull 后需要重装依赖的触发文件：锁文件本身、package.json、workspace 定义；
 * 任一被 pull 改动说明依赖树可能变化，需要 pnpm install 同步 node_modules
 */
const DEPS_TRIGGER_FILES = [
  "pnpm-lock.yaml",
  "package.json",
  "pnpm-workspace.yaml",
  ...LOCK_FILES,
];

/**
 * 内置更新源表：本体与 liulian-plugin 各有 Gitee/GitCode 两个公开镜像，
 * 作为台账缓存缺失时的兜底候选；主候选来自台账收录地址（见 ledgerCandidates）
 */
const UPDATE_SOURCES = {
  "MangoCat-Yunzai": [
    "https://gitee.com/huifeidemangguomao/MangoCat-Yunzai",
    "https://gitcode.com/huifeidemangguomao/MangoCat-Yunzai",
  ],
  "liulian-plugin": [
    "https://gitee.com/huifeidemangguomao/liulian-plugin",
    "https://gitcode.com/huifeidemangguomao/liulian-plugin",
  ],
};

export class update extends plugin {
  constructor() {
    super({
      name: "更新",
      dsc: "#更新 #强制更新",
      event: "message",
      priority: 4000,
      rule: [
        {
          reg: "^#更新日志$",
          fnc: "updateLog",
        },
        {
          reg: "^#(静默)?全部(强制)?更新$",
          fnc: "updateAll",
          permission: "master",
        },
        {
          reg: "^#(强制)?更新",
          fnc: "update",
        },
      ],
    });

    this.typeName = "MangoCat-Yunzai";
    this.messages = [];
  }

  async update() {
    if (!this.e.isMaster) return false;
    if (uping) {
      await this.reply("已有命令更新中..请勿重复操作");
      return;
    }

    if (/详细|详情|面板|面版/.test(this.e.msg)) return false;

    /** 获取插件 */
    let plugin = this.getPlugin();

    if (plugin === false) return false;

    /** 检查git安装 */
    if (!(await this.checkGit())) return;

    /** 执行更新 */
    await this.runUpdate(plugin);

    /** 是否需要重启 */
    if (this.isUp) {
      // await this.reply('即将执行重启，以应用更新')
      setTimeout(() => this.restart(), 2000);
    }
  }

  async checkGit() {
    let ret = await execSync("git --version", { encoding: "utf-8" });
    if (!ret || !ret.includes("git version")) {
      await this.reply("请先安装git");
      return false;
    }

    return true;
  }

  getPlugin(plugin = "") {
    if (!plugin) {
      plugin = this.e.msg.replace(/#|更新|强制/g, "");
      if (!plugin) return "";
    }

    let path = `./plugins/${plugin}/.git`;

    if (!fs.existsSync(path)) return false;

    this.typeName = plugin;
    return plugin;
  }

  async execSync(cmd) {
    return new Promise((resolve, reject) => {
      exec(cmd, { windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => {
        resolve({ error, stdout, stderr });
      });
    });
  }

  /**
   * pull 前暂存本地未提交改动（含插件清洗产生的修改）
   * 目的：工作区有改动时 git pull 会被拒绝,用 stash 暂存而非 commit——
   * 更新只应拉代码,不应在插件仓库里产生任何提交;
   * pull 成功后 stash pop 把改动放回,冲突时锁文件自动取更新后版本解决,其余冲突保留 stash。
   * 仅处理有 .git 的独立仓库目录，主仓库跟踪的插件（无 .git）跳过。
   * @param {string} plugin 插件名（空=更新本体主仓库）
   * @returns {Promise<boolean>} 是否执行了 stash
   */
  async preCommit(plugin = "") {
    try {
      const dir = plugin ? `./plugins/${plugin}` : ".";
      if (!fs.existsSync(`${dir}/.git`)) return false;
      const status = await this.execSync(`git -C "${dir}" status --porcelain`);
      if (status.error || !status.stdout.trim()) return false;
      const ret = await this.execSync(`git -C "${dir}" stash push -u -m "更新前暂存"`);
      if (ret.error) {
        logger.debug(`[更新] ${plugin || "本体"} 暂存本地改动失败：${ret.error.message}`);
        return false;
      }
      logger.mark(`[更新] ${plugin || "本体"} 已暂存本地改动，更新后恢复`);
      return true;
    } catch (err) {
      logger.debug(`[更新] ${plugin || "本体"} 暂存本地改动失败：${err.message}`);
      return false;
    }
  }

  /**
   * pull 后恢复 preCommit 暂存的本地改动;
   * 冲突时若未合并文件全部是可再生锁文件，自动取更新后版本解决并弹出 stash；
   * 其余冲突保留 stash 不丢弃
   */
  async postRestore(plugin = "") {
    try {
      const dir = plugin ? `./plugins/${plugin}` : ".";
      if (!fs.existsSync(`${dir}/.git`)) return;
      // 只看栈顶第一条:是本次更新打的标记才 pop,防止误弹用户自己的旧 stash
      const top = await this.execSync(`git -C "${dir}" stash list -n 1`);
      if (top.error || !/更新前暂存/.test(top.stdout)) return;
      const ret = await this.execSync(`git -C "${dir}" stash pop`);
      if (ret.error) {
        if (this.lockAutoResolve() && (await this.resolveLockfileConflicts(dir, plugin))) return;
        logger.mark(`[更新] ${plugin || "本体"} 恢复暂存改动有冲突，已保留在 stash，可自行处理：git -C ${dir} stash pop`);
        return;
      }
      logger.mark(`[更新] ${plugin || "本体"} 已恢复暂存的本地改动`);
    } catch (err) {
      logger.debug(`[更新] ${plugin || "本体"} 恢复暂存改动失败：${err.message}`);
    }
  }

  /**
   * pop 冲突时检查未合并文件:全部属于可再生锁文件才自动解决——
   * checkout HEAD 同时清掉索引未合并项和工作区冲突标记，取 pull 后版本；
   * 此时 stash 内容除被有意丢弃的锁文件漂移外均已放回，弹出栈顶备份，
   * 避免未合并状态残留导致下一次 pull 报 unmerged files
   * @returns {Promise<boolean>} 是否已自动解决
   */
  async resolveLockfileConflicts(dir, plugin) {
    const unmerged = await this.execSync(`git -C "${dir}" diff --name-only --diff-filter=U`);
    if (unmerged.error || !unmerged.stdout.trim()) return false;
    const files = unmerged.stdout.trim().split("\n").map((f) => f.trim());
    if (files.some((f) => !LOCK_FILES.includes(f))) return false;
    const resolve = await this.execSync(`git -C "${dir}" checkout HEAD -- ${files.map((f) => `"${f}"`).join(" ")}`);
    if (resolve.error) return false;
    const drop = await this.execSync(`git -C "${dir}" stash drop stash@{0}`);
    if (drop.error) {
      logger.mark(`[更新] ${plugin || "本体"} 已取更新后版本解决锁文件冲突，stash 备份未弹出，可自行清理：git -C ${dir} stash list`);
      return true;
    }
    logger.mark(`[更新] ${plugin || "本体"} 锁文件冲突已取更新后版本自动解决（本地锁文件漂移已丢弃，重新安装依赖即可再生）`);
    return true;
  }

  /** 更新器配置 bot.yaml updating 段；文件缺失或解析失败按默认值处理 */
  updingCfg() {
    try {
      return cfg.getConfig("bot")?.updating || {};
    } catch {
      return {};
    }
  }

  /** 锁文件冲突是否自动处理：默认开，updating.lockAutoResolve=false 关闭 */
  lockAutoResolve() {
    return this.updingCfg().lockAutoResolve !== false;
  }

  /**
   * pull 后自动重装依赖：判定依据是本次拉取前后提交之间的文件差异
   * （git diff --name-only），不解析 pull 的可读输出，避免输出格式/语言差异导致漏判；
   * 子包（插件）依赖由本体 workspace 统一安装，插件目录不单独跑 pnpm。
   * 安装失败只记日志并提示手动安装，不推翻已成功的更新结果。
   * @param {string} plugin 插件名（空=本体主仓库）
   * @param {string} oldCommitId 拉取前的提交号（缺省取本次更新记录的值）
   */
  async installDeps(plugin, oldCommitId = this.oldCommitId) {
    try {
      if (this.updingCfg().installDeps === false) return;
      if (plugin) return; // 子包依赖随本体 workspace 安装，插件目录不单独跑 pnpm
      if (!oldCommitId) return;

      const ret = await this.execSync(`git -C "." diff --name-only ${oldCommitId}..HEAD`);
      if (ret.error || !ret.stdout.trim()) return;
      const changed = ret.stdout
        .trim()
        .split("\n")
        .map((file) => file.trim());
      if (!changed.some((file) => DEPS_TRIGGER_FILES.includes(file))) return;

      logger.mark(`[更新] 依赖文件有变化（${changed.filter((f) => DEPS_TRIGGER_FILES.includes(f)).join(", ")}），开始 pnpm install`);
      await this.reply(`检测到依赖文件变化，开始安装依赖...`);
      const install = await this.execSync(`pnpm install`);
      if (install.error) {
        logger.error(`[更新] pnpm install 失败：${lodash.trim(install.error?.message || String(install.error))}`);
        await this.reply(`依赖安装失败，请手动执行 pnpm install\n${lodash.trim(String(install.error?.message || install.error))}`);
        return;
      }
      logger.mark(`[更新] 依赖安装完成`);
    } catch (err) {
      logger.debug(`[更新] 依赖安装异常：${err?.message || err}`);
    }
  }

  async getBranch(plugin = "") {
    const cm = plugin
      ? `git -C ./plugins/${plugin}/ rev-parse --abbrev-ref HEAD`
      : "git rev-parse --abbrev-ref HEAD";
    const ret = await this.execSync(cm);
    return ret.error ? "" : lodash.trim(ret.stdout);
  }

  /**
   * 清理历史自动提交产生的本地领先 commit(仅本工具造成的垃圾):
   * 若本地领先远端的提交全部是"自动提交本地改动",则对齐远端丢弃;
   * 混有其他提交(用户自己的改动)则不动,避免误伤。
   * @param {string} plugin 插件名（空=更新本体主仓库）
   */
  async autoCleanLocalCommits(plugin = "") {
    try {
      const dir = plugin ? `./plugins/${plugin}` : ".";
      if (!fs.existsSync(`${dir}/.git`)) return;
      const branchRet = await this.execSync(`git -C "${dir}" rev-parse --abbrev-ref HEAD`);
      if (branchRet.error || !branchRet.stdout.trim()) return;
      const branch = lodash.trim(branchRet.stdout);
      await this.execSync(`git -C "${dir}" fetch origin`);
      const logRet = await this.execSync(`git -C "${dir}" log origin/${branch}..HEAD --pretty=%s`);
      if (logRet.error || !logRet.stdout.trim()) return;
      const subjects = lodash.trim(logRet.stdout).split("\n");
      // 旧更新链产生的本地垃圾提交:
      //  - "自动提交本地改动"(旧 preCommit 方案)
      //  - "Merge branch ..."(旧 pull --no-rebase 在分叉时自动产生的合并提交,
      //    标题常含远程 URL 如 "of https://gitee.com/...";本地领先远端的提交里
      //    Merge 开头只可能是旧更新链产物,远端的合并提交不会出现在本地领先侧)
      //  - "update README.md." 类纯文档提交(自动化流程误提交,无保留价值,直接丢弃)
      // 领先提交里只要有一个不属于上述垃圾,就不动
      const junkRe = /自动提交本地改动|^Merge branch '|^update README/i;
      if (subjects.some((s) => !junkRe.test(s))) return;
      await this.execSync(`git -C "${dir}" reset --hard origin/${branch}`);
      logger.mark(`[更新] ${plugin || "本体"} 已清理 ${subjects.length} 个历史自动提交/合并残留，对齐远端`);
    } catch (err) {
      logger.debug(`[更新] ${plugin || "本体"} 自动清理本地提交失败：${err.message}`);
    }
  }

  async runUpdate(plugin = "") {
    this.isNowUp = false;

    // pull 前探活：远端失效时按台账收录地址换源，全部不可用则直接给出可读错误
    // （远端 404/转私有/风控时 gitee 要求输用户名，GIT_TERMINAL_PROMPT=0 下表现为
    // could not read Username，用户看不出真实原因，必须在拉取前拦下）
    try {
      await this.ensureSource(plugin);
    } catch (err) {
      logger.mark(`${this.e.logFnc} 更新中止：${err.message}`);
      await this.reply(`【${plugin || this.typeName}】${err.message}`);
      return false;
    }

    let cm = "git pull --ff-only";

    let type = "更新";
    const isForce = this.e.msg.includes("强制");
    if (isForce) {
      type = "强制更新";
      // 按实际分支重置(勿写死 origin/main),插件目录需加 -C 前缀
      const branch = (await this.getBranch(plugin)) || "main";
      const gitDir = plugin ? `git -C ./plugins/${plugin}/` : "git";
      cm = `${gitDir} fetch --all && ${gitDir} reset --hard origin/${branch} && ${gitDir} pull --ff-only`;
    }

    if (plugin) {
      cm = `git -C ./plugins/${plugin}/ pull --ff-only`;
    }

    // pull 前暂存本地未提交改动（含插件清洗改动），避免 pull 因本地修改被拒;
    // 强制更新走 reset --hard 直接对齐远端，无需暂存
    if (!isForce) await this.autoCleanLocalCommits(plugin);
    let stashed = false;
    if (!isForce) stashed = await this.preCommit(plugin);

    this.oldCommitId = await this.getcommitId(plugin);

    logger.mark(`${this.e.logFnc} 开始${type}：${this.typeName}`);

    await this.reply(`开始#${type}${this.typeName}`);
    uping = true;
    let ret = await this.execSync(cm);
    uping = false;

    // 凭据类报错（远端异常要求登录）自动换源重试：本体与绑定插件有多个公开镜像
    if (ret.error && this.isAuthError(ret)) {
      const switched = await this.switchSource(plugin);
      if (switched) {
        uping = true;
        ret = await this.execSync(cm);
        uping = false;
      }
    }

    if (ret.error) {
      // pull 失败也要把暂存的改动放回,不弄丢用户数据
      if (stashed) await this.postRestore(plugin);
      // 失败上下文全量落日志：远端、命令、stderr/stdout，否则事后无从排查
      logger.error(
        `[更新失败] ${this.typeName}\n` +
        `远端: ${(await this.getRemoteUrl(plugin)) || "未知"}\n` +
        `命令: ${cm}\n` +
        `错误: ${lodash.trim(ret.error?.message || ret.error)}\n` +
        `stderr: ${lodash.trim(String(ret.stderr || "")).slice(0, 2000) || "(空)"}\n` +
        `stdout: ${lodash.trim(String(ret.stdout || "")).slice(0, 1000) || "(空)"}`,
      );
      this.gitErr(ret.error, ret.stdout, plugin);
      // 分叉导致 fast-forward 失败时自查:自动列出本地领先远端的提交,分叉原因直接随回复返回
      if (/fast-forward|Diverging|Not possible/i.test(String(ret.error))) {
        const divergeBranch = (await this.getBranch(plugin)) || "";
        const divergeDir = plugin ? `./plugins/${plugin}` : ".";
        if (divergeBranch && fs.existsSync(`${divergeDir}/.git`)) {
          const listRet = await this.execSync(`git -C "${divergeDir}" log origin/${divergeBranch}..HEAD --oneline`);
          if (!listRet.error && listRet.stdout.trim()) {
            const list = lodash.trim(listRet.stdout).split("\n").slice(0, 10).join("\n");
            await this.reply(`【${this.typeName}】本地领先远端的提交(分叉原因，前10条)：\n${list}\n可用 #强制更新${plugin || ""} 对齐远端`);
          }
        }
      }
      return false;
    }

    if (stashed) await this.postRestore(plugin);

    await this.installDeps(plugin);

    let time = await this.getTime(plugin);

    if (/Already up|已经是最新/g.test(ret.stdout)) {
      await this.reply(`${this.typeName}已经是最新\n最后更新时间：${time}`);
    } else {
      await this.reply(`${this.typeName}更新成功\n更新时间：${time}`);
      this.isUp = true;
      let log = await this.getLog(plugin);
      await this.reply(log);
    }

    logger.mark(`${this.e.logFnc} 最后更新时间：${time}`);

    return true;
  }

  /**
   * 是否凭据类错误：公开仓库匿名拉取本不需要登录，
   * 报"要求输入用户名"说明远端不可匿名读（remote 被改错/被风控），可尝试换源
   */
  isAuthError(ret) {
    const msg = String(ret.error || "") + String(ret.stderr || "");
    return /could not read Username|terminal prompts disabled/i.test(msg);
  }

  /**
   * 候选源：台账收录地址（data/panel/ledger.json 缓存，面板维护）优先，内置源表兜底。
   * 本体在台账里也有收录条目，plugin 为空时按目录名 MangoCat-Yunzai 匹配。
   */
  ledgerCandidates(plugin = "") {
    const key = plugin || "MangoCat-Yunzai";
    let fromLedger = [];
    try {
      const cache = JSON.parse(fs.readFileSync("data/panel/ledger.json", "utf8"));
      fromLedger = candidatesFromLedger(cache.items || [], key);
    } catch {}
    return [...fromLedger, ...(UPDATE_SOURCES[key] || [])];
  }

  /**
   * 探活并按候选源换源；全部不可用抛可读错误（runUpdate 拦下直接回复用户）。
   * @returns {Promise<boolean>} 是否切换到了新源
   */
  async ensureSource(plugin = "") {
    const { switched } = await ensureRemoteUsable({
      dir: plugin ? `./plugins/${plugin}` : ".",
      candidates: this.ledgerCandidates(plugin),
      log: (m) => logger.mark(`[更新] ${plugin || "本体"} ${m}`),
    });
    return switched;
  }

  /**
   * 凭据类报错时换源重试的兜底入口（探活+换源已前移到 runUpdate 开头，
   * 这里覆盖"探活时远端还活着、拉取时才失效"的窗口期）。
   * @param {string} plugin 插件名（空=本体主仓库）
   * @returns {Promise<boolean>} 是否成功切换到可用源
   */
  async switchSource(plugin = "") {
    try {
      return await this.ensureSource(plugin);
    } catch {
      // 所有候选源都不通，ensureRemoteUsable 内已恢复原 remote，交回外层按原样报错
      return false;
    }
  }

  async getcommitId(plugin = "") {
    let cm = "git rev-parse --short HEAD";
    if (plugin) {
      cm = `git -C ./plugins/${plugin}/ rev-parse --short HEAD`;
    }

    let commitId = await execSync(cm, { encoding: "utf-8" });
    commitId = lodash.trim(commitId);

    return commitId;
  }

  async getTime(plugin = "") {
    let cm =
      'git log  -1 --oneline --pretty=format:"%cd" --date=format:"%m-%d %H:%M"';
    if (plugin) {
      cm = `cd ./plugins/${plugin}/ && git log -1 --oneline --pretty=format:"%cd" --date=format:"%m-%d %H:%M"`;
    }

    let time = "";
    try {
      time = await execSync(cm, { encoding: "utf-8" });
      time = lodash.trim(time);
    } catch (error) {
      logger.error(error.toString());
      time = "获取时间失败";
    }

    return time;
  }

  /** 当前远端 URL（日志与诊断用）；取不到返回空串 */
  async getRemoteUrl(plugin = "") {
    const dir = plugin ? `./plugins/${plugin}` : ".";
    const ret = await this.execSync(`git -C "${dir}" remote get-url origin`);
    return ret.error ? "" : lodash.trim(ret.stdout);
  }

  async gitErr(err, stdout, plugin = "") {
    let msg = "更新失败！";
    let errMsg = err.toString();
    stdout = stdout.toString();

    if (errMsg.includes("Timed out")) {
      let remote = errMsg.match(/'(.+?)'/g)[0].replace(/'/g, "");
      await this.reply(msg + `\n连接超时：${remote}`);
      return;
    }

    if (/Failed to connect|unable to access/g.test(errMsg)) {
      let remote = errMsg.match(/'(.+?)'/g)[0].replace(/'/g, "");
      await this.reply(msg + `\n连接失败：${remote}`);
      return;
    }

    if (errMsg.includes("be overwritten by merge")) {
      await this.reply(
        msg +
          `存在冲突：\n${errMsg}\n` +
          "请解决冲突后再更新，或者执行#强制更新，放弃本地修改",
      );
      return;
    }

    if (stdout.includes("CONFLICT")) {
      await this.reply([
        msg + "存在冲突\n",
        errMsg,
        stdout,
        "\n请解决冲突后再更新，或者执行#强制更新，放弃本地修改",
      ]);
      return;
    }

    await this.reply([errMsg, stdout]);
  }

  async updateAll() {
    let dirs = fs.readdirSync("./plugins/");

    const originalReply = this.reply;
    // 静默模式：全程进度不再逐条播报，收进数组最后合并成一条转发
    const silent = /^#静默全部/.test(this.e.msg);
    if (silent) {
      await originalReply.call(this, `开始执行静默全部更新,请稍等...`);
      this.reply = (message) => {
        this.messages.push(message);
      };
    }

    await this.runUpdate();

    for (let plu of dirs) {
      plu = this.getPlugin(plu);
      if (plu === false) continue;
      await common.sleep(1500);
      await this.runUpdate(plu);
    }

    if (silent) {
      if (this.messages.length)
        await originalReply.call(this, await this.makeForwardMsg(`全部更新日志，共${this.messages.length}段`, this.messages));
      this.reply = originalReply;
      this.messages = [];
    }

    if (this.isUp) {
      // await this.reply('即将执行重启，以应用更新')
      setTimeout(() => this.restart(), 2000);
    }
  }

  restart() {
    new Restart(this.e).restart();
  }

  async getLog(plugin = "") {
    let cm =
      'git log  -20 --oneline --pretty=format:"%h||[%cd]  %s" --date=format:"%m-%d %H:%M"';
    if (plugin) {
      cm = `cd ./plugins/${plugin}/ && ${cm}`;
    }

    let logAll;
    try {
      logAll = await execSync(cm, { encoding: "utf-8" });
    } catch (error) {
      logger.error(error.toString());
      this.reply(error.toString());
    }

    if (!logAll) return false;

    logAll = logAll.split("\n");

    let log = [];
    for (let str of logAll) {
      str = str.split("||");
      if (str[0] == this.oldCommitId) break;
      if (str[1].includes("Merge branch")) continue;
      log.push(str[1]);
    }
    let line = log.length;
    log = log.join("\n\n");

    if (log.length <= 0) return "";

    let end = "";
    if (!plugin) {
      end =
        "更多详细信息，请前往gitee查看\nhttps://gitee.com/huifeidemangguomao/MangoCat-Yunzai/edit/main/";
    }

    log = await this.makeForwardMsg(
      `${plugin || "MangoCat-Yunzai"}更新日志，共${line}条`,
      log,
      end,
    );

    return log;
  }

  async makeForwardMsg(title, msg, end) {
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

    if (end) {
      forwardMsg.push({
        ...userInfo,
        message: end,
      });
    }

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

  async updateLog() {
    let log = await this.getLog();
    await this.reply(log);
  }
}
