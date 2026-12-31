# MangoCat-Yunzai v3 

[![AtomGitStars](https://atomgit.com/bairimenggongchang/MangoCat-Yunzai/star/badge.svg)](https://atomgit.com/bairimenggongchang/MangoCat-Yunzai)
[**Gitee**](https://gitee.com/huifeidemangguomao/MangoCat-Yunzai.git) /[**Gitcode**](https://gitcode.com/huifeidemangguomao/MangoCat-Yunzai.git) 

基于喵版[Miao-Yunzai v3.0](https://gitee.com/yoimiya-kokomi/Miao-Yunzai)&[Yunzai-Bot v3.0](https://gitee.com/le-niao/Yunzai-Bot)改造

需要同时安装[liulian-plugin](https://github.com/FlyingMangoCat/liulian-plugin)[Gitee](https://gitee.com/huifeidemangguomao/liulian-plugin)

⚠️项目仅供学习交流使用，严禁用于任何商业用途和非法行为

<details><summary>**文档**</summary>

- [文档索引](./docs/README.md)：按角色找文档
- [插件生态与兼容契约 v0.1](./docs/plugin-contract.md)：兼容基线、安全红线、收录与排序、修订流程
- [工程与工具流程](./docs/engineering-workflow.md)：审计脚本用法、插件收录检查、PR 要求
- [纯净插件](https://gitee.com/huifeidemangguomao/yunzai-one-button/blob/master/include.md)：通过审计收录的插件目录（⚠️由ai审计，使用前请确认作者口碑社区风评以及面板评分后综合判断，产生的一切后果自负，本目录仅供参考⚠️收录不完整，如需加入请联系我们进行审计上架）

</details> 

## 使用方法（[一键安装脚本](https://gitee.com/huifeidemangguomao/yunzai-one-button)）

> 环境准备： Windows or Linux，Node.js（ [版本至少v20.6以上](https://nodejs.cn/en/download) ）， [Redis](https://redis.io/docs/getting-started/installation/ )

1.克隆项目并安装liulian-plugin

请根据网络情况选择Github安装或Gitee安装

* 使用 Github 
```
git clone https://github.com/FlyingMangoCat/MangoCat-Yunzai.git
cd MangoCat-Yunzai
git clone https://github.com/FlyingMangoCat/liulian-plugin.git ./plugins/liulian-plugin/
```
* 使用Gitee
```
git clone https://gitee.com/huifeidemangguomao/MangoCat-Yunzai.git
cd MangoCat-Yunzai
git clone https://gitee.com/huifeidemangguomao/liulian-plugin.git ./plugins/liulian-plugin/
```
* 使用Gitcode
```
git clone https://gitcode.com/huifeidemangguomao/MangoCat-Yunzai.git
cd MangoCat-Yunzai
git clone https://gitcode.com/huifeidemangguomao/liulian-plugin.git ./plugins/liulian-plugin/
```

2.启用 pnpm（Node 自带 Corepack，已安装的可以跳过）

```
corepack enable
corepack prepare pnpm@12.3.4 --activate
```

* 如果 Corepack 不可用，可参考 [pnpm 安装文档](https://pnpm.io/zh/installation) 手动安装 pnpm 12.3.4。

3.安装依赖

* 直接安装
```
pnpm install -P
```
* 如依赖安装缓慢或失败，可尝试更换国内npm源后再执行install命令
```
pnpm config set registry https://registry.npmmirror.com
pnpm install -P
```

4.运行（首次运行按提示输入登录）

```
node app
```

## 协议端接入

除内置 icqq 外，支持接入以下协议端：

**OneBotv11**（NapCat、LLOneBot、Lagrange 等）：

1. 在协议端配置反向 WebSocket（reverse WS），地址填 `ws://127.0.0.1:25527/OneBotv11`（端口为本体 HTTP 服务端口，见 `config/server.yaml`）
2. 若在 `config/server.yaml` 的 `auth` 中配置了鉴权，需在协议端填入对应的 access token
3. 重启本体的同时启动协议端，看到连接成功日志即可

**Milky**（Lagrange.Milky、Yogurt 等任一 Milky v1 协议端）：

1. 部署并登录 Milky 协议端，开启其 HTTP 服务，记下监听地址与 access token
2. 在 `config/config/milky.yaml` 的 `accounts` 中填入 endpoint 与 token（首次启动会自动生成该文件）
3. 重启本体，日志出现「Milky(milky) 已连接」即为成功

**QQ 官方机器人**（开放平台，非普通 QQ 号登录，不需要扫码）：

1. 打开 QQ 机器人开放平台 https://q.qq.com 创建机器人应用（需审核），在管理端「开发设置」页拿到 AppID 和 AppSecret
2. 在 `config/config/qqbot.yaml` 的 `accounts` 中填入 appid 与 secret（首次启动会自动生成该文件），首次运行也可通过登录菜单直接生成
3. 重启本体，日志出现「QQ官方机器人(xxx) 已连接」即为成功
4. 机器人需在平台上「上线」并添加进群/频道才会收到消息；群聊里需 @机器人 触发，命令形式如「#@帮助」

## Web 管理面板

本体自带管理面板，默认开启，浏览器访问 `http://127.0.0.1:25527/panel/`（本体的 HTTP 服务端口）。

- 首次访问按页面提示设置面板密码
- 支持插件管理（可选一键安装收录插件）、配置修改、资源监控、运行日志查看等
- 敏感操作（安装/卸载插件、修改主人 QQ 与黑白名单等）会向主人 QQ 私聊发确认请求
  - 面板总开关等配置见 `config/default_config/panel.yaml`

## 常见问题

### 从其他版本迁移到 MangoCat-Yunzai

`fmc.js` 是迁移脚本，放在**其他 Yunzai 版本（如 Miao-Yunzai、TRSS-Yunzai 等）的根目录**下执行，会自动把该目录切换为 MangoCat-Yunzai。

使用方法：

```bash
# 1. 从本仓库复制 fmc.js 到要迁移的 Yunzai 目录下
cp MangoCat-Yunzai/fmc.js /path/to/other-yunzai/

# 2. 进入该目录执行
cd /path/to/other-yunzai
node fmc
```

执行流程：
1. 备份当前配置（`bot.yaml`、`qq.yaml`、`other.yaml`、`server.yaml`）
2. 添加 FMC 远程仓库并拉取代码
3. 清理旧文件，切换到 FMC master 分支
4. 恢复之前备份的配置
5. 安装依赖
6. 清理临时备份

迁移完成后配置不变，直接重启 Bot 即可使用。

### puppeteer 相关问题

linux环境，其他环境请自行探索

```sh
    puppeteer Chromium 启动中...
    Error: Failed to launch the browser process!
```
1. 先检查node版本是否大于20.6 (不满足请升级版本)
```sh
    node -v
```
2. 如果大于20.6 则可能是缺失一些库 请安装这些 (点击代码块右上角直接复制,如果报错可以尝试 sudo)

### 依赖库
```sh
    yum install pango.x86_64 libXcomposite.x86_64 libXcursor.x86_64 libXdamage.x86_64 libXext.x86_64 libXi.x86_64 libXtst.x86_64 cups-libs.x86_64 libXScrnSaver.x86_64 libXrandr.x86_64 GConf2.x86_64 alsa-lib.x86_64 atk.x86_64 gtk3.x86_64 -y
```

## 致谢

|                           Nickname                            | Contribution      |
|:-------------------------------------------------------------:|-------------------|
|[Yunzai v3.0](https://gitee.com/le-niao/Yunzai-Bot)      | 乐神的Yunzai-Bot V3 |
|[Miao-Yunzai v3.0](https://gitee.com/yoimiya-kokomi/Miao-Yunzai)      | 喵喵的Yunzai-Bot V3 |
|[Yi0086](https://gitee.com/yi0086) | 提供技术支持 |
|[释羽墨](https://space.bilibili.com/637665039) | 画师 |
|[萧枘（会飞的橘子猫）](https://gitee.com/xiaoxiaorurui) | 上传、整理仓库内容及解答问题 |
|[星光（会飞的星光猫）](https://gitee.com/xingguangwojiusibaozi) | 宣传，配音，画师 |
|[GardenHamster](https://github.com/GardenHamster/GenshinPray) | 模拟抽卡背景素材来源  |
|[西风驿站](https://bbs.mihoyo.com/ys/collection/839181)      | 角色攻略图来源  |
|[米游社友人A](https://bbs.mihoyo.com/ys/collection/428421)     | 角色突破素材图来源 |
