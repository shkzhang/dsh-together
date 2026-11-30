# Agent Note: Federated Harness 把 ZCode 套餐模型桥接为个人 provider

Status: implemented

[English](2026-09-19-federated-harness-zcode-plan-bridge.md) | 中文

> 取代 [ZCode 官方模型决策](2026-09-18-federated-harness-zcode-official-models.md)中"官方模型不提供"的决定：当时的阻碍是账号推送机制，下述桥接完全绕开了它。

## 问题

官方套餐模型（如 BigModel 套餐的 GLM-5.3-Flash）此前每轮都以 `Provider Registry 中不存在 Provider` 失败，因为 app-server 协议只从桌面 app 推送的账号快照实例化套餐 provider。选择套餐模型必须打开 ZCode 桌面 app 并在其中切换，而 DSH 只能提供个人 provider。

## 调查发现

- 桌面 app 把每个已认证套餐物化为 `~/.zcode/v2/config.json` 里的活跃 provider 条目：每个套餐的端点与**明文 api key**（`options.baseURL` + `options.apiKey`），可用性在 `coding-plan-cache.json`，选择器状态在 `setting.json`（`modelProviderFamilySelectedKeys`）。
- 套餐之间靠**端点 + key** 区分，不靠请求参数：coding 套餐直连 `open.bigmodel.cn/api/anthropic`，用 49 字符签名 key（`<id>.<secret>`，个人/团队两个槽位值相同）；体验（start）套餐走 `zcode.z.ai/api/v1/zcode-plan` 网关，凭据是 204 字符的非签名令牌；闲时套餐另有网关。
- runtime 用套餐凭据签名模型请求并拒绝其他形状：`Client signing credential must contain one separator`。网关套餐还要求挑战头（裸 token 探测返回 `captcha verify failed`），静态 key 无法桥接。
- 个人 provider 是 standalone app-server 唯一自行实例化的 provider 类，接受任意 provider id、自己的端点和 api key。

## 决策

把符合条件的套餐桥接进个人 provider 空间。provider 在每次 spawn 和目录读取时读取产品自身文件并：

1. 为每个"条目启用 + 持有**签名格式 key**（恰好一个分隔符——runtime 自己的要求）+ 套餐缓存标记可用"的套餐合成一条个人 provider 规则；
2. 把这些规则合并到用户自己的规则之后（用户 id 优先），写入 **DSH 托管配置文件** `~/.dsh/federated-harness/zcode-provider-config.json`——原子写入、内容不变则不写；
3. 把 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 指向托管文件，使子进程 registry 原生实例化套餐行。

ZCode 4.0 的内置注册表加入新模型后，旧套餐条目的 `models` 可能保持不变。选择器与 app-server 共用注册表路径和套餐解析逻辑。除非父进程明确指定注册表，否则当前安装版本的端点缓存优先于随包种子。对满足桥接条件的旧个人套餐或体验套餐，解析器按准确的账号 provider 匹配，读取有序的 `builtinModelIds`，排除该 provider 明确禁用的模型；没有可用的匹配名单时才使用旧配置里的模型键。注册表不授予套餐资格，也不提供套餐凭据；个人套餐不会采用团队套餐的模型名单。思考强度滑块也从这份内置注册表读取档位；只替换请求映射的端点规则不会移除从模型系列继承的档位。

目录将 `bigmodel-coding-plan/<model>` 行（ZCode 选择器当前指向的套餐排在最前）与个人行并列；选中哪行就消耗哪个套餐的额度。Together 不写入 ZCode 自有配置。

模型目录和发送准备读取运行中 app-server 使用的注册表文件。内容变更时，Together 先更新托管合并文件（如有），再等待核心确认 `provider/refreshRegistry`，然后发布新目录或发起轮次。仅仅读取文件不能保证核心已经识别新增的个人 API 模型。该调用为现有会话重新加载注册表，不重启核心，也不重发消息。启动时没有桥接套餐的进程继续使用个人文件，直到下次启动；该调用不能切换配置路径。不支持该调用的旧版核心沿用原有的加载行为。

子进程还会从安装 app 的 Info.plist 读取 `ZCODE_APP_VERSION`（环境未携带时）——这是事实来源信息（runtime 正提取自该 app），使 `User-Agent: ZCode/3.12.3` 与 `X-ZCode-App-Version` 与桌面端一致。`X-Title` 宿主标记保持 `Z Code@cli`：它是唯一如实说明宿主不是桌面 app 的头，伪造它等于误报客户端身份。

## 范围边界

网关套餐（体验/start、闲时）不桥接：其端点拒绝静态签名 key（要求挑战验证），其存储凭据也不是签名 key。这些套餐仍只能在桌面 app 使用；当它们是仅有的套餐时，桥接降级为只有个人行，目录中不出现、也无不必要日志。

## 备选方案

**模拟桌面端的账号推送**（`provider/updateAccountConfig`）：子进程接受推送但七组探针变体下 provider 均未实例化——无可观察契约的私有语义。

**用单条动态行跟随选择器**：被显式的每套餐行否决——行 id 稳定、不会在对话中途意外切换，且选择器的选择本就体现在行排序上。

**整体冒充桌面身份**（`X-Title: Z Code@electron`）：离事实一个头而已且毫无收益——额度记账按账号 + 端点，不按宿主标记。

## 风险

- **文件格式依赖。** `config.json`/`setting.json`/`coding-plan-cache.json` 是产品内部状态；更新若改变其形状，桥接降级为只有个人行（每处读取独立防护），不会变成失败轮次。
- **key 轮换。** 目录刷新和新轮次会检查注册表输入有没有变化，包括已桥接套餐的 key。
- **非签名套餐凭据**按 runtime 自己的分隔符要求过滤；未来若出现其他有效形状需要重新审视过滤器——失败模式是目录缺席，不是坏轮次。
