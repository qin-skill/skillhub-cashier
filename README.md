# SkillHub 中文技能铺 · 扫码收银台

给 SkillHub 上的付费技能提供「真人支付宝扫码付款」网页入口。

## 架构

- 部署位置：ECS `8.136.122.34`（Windows Server）的 `C:\skillhub-cashier`，端口 `8787`
- 与中转平台完全隔离：只读调用 `C:\relay-agent\alipay-bot-cli\alipay-bot.exe`，不修改 `C:\relay-agent` 下任何文件、不占用 RelayAgent 任务名、只新增自己的计划任务 `SkillHubCashier` 与防火墙规则 `SkillHub Cashier 8787`
- 流程：页面填需求 → 向 FC 取 402 账单 → ECS 上的 alipay-bot 生成支付宝收银台链接 → 页面展示二维码 → 后台每 5 秒用 CLI 查询付款并带回 Payment-Proof → FC 验付、生成成品 → 页面展示

## 文件

- `server.mjs`：HTTP 服务 + 订单管理 + 后台轮询
- `skills.json`：199 个付费技能（名称、金额取 FC `PRICING`/`GOODS_NAME`）
- `public/index.html`、`public/pay.html`：技能列表页与付款页
- `start.bat`：启动脚本（设置 USERPROFILE 使 alipay-bot 找到 Administrator 下已绑定的钱包）
- 运行数据：`data/orders/<id>/`、`data/cashier.log`、`service.log`

## 常用命令（ECS）

```powershell
schtasks /query /tn SkillHubCashier          # 看计划任务
schtasks /run /tn SkillHubCashier            # 启动
schtasks /change /tn SkillHubCashier /disable # 停用（回滚）
Get-Content C:\skillhub-cashier\data\cashier.log -Tail 30 -Encoding UTF8
```

## 回滚

1. `schtasks /change /tn SkillHubCashier /disable`（或 `/delete`）
2. 停掉占用 8787 的 node 进程
3. 删除防火墙规则 `SkillHub Cashier 8787`
4. 在阿里云安全组删除入方向 TCP 8787 规则
