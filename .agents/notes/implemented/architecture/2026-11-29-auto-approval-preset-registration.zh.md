# 启动 Profile 时注册 Together 自动审批预设

权限服务在启动时读取已配置的预设。它的运行时注册接口仅供宿主保留的 `auto` 预设使用，审批语义不同。整段替换 Profile 的 `permission.config` 会覆盖其他预设，因此 Together 在宿主权限服务启动前通过 Cordis 配置钩子追加自己的预设。插件为官方 `permission` 条目声明启动依赖，不依赖模块导入时序。自定义覆盖层若替换该条目的 `inject` 列表，需要保留 `togetherPermissionPresetDefaults` 才能保证启动顺序；宿主补丁会替换该列表，不会合并。

已发布的 Cordis 把 Fiber 作为显式参数传入，参考源码则将其绑定到 `this`；配置钩子兼容这两种方式，并跳过没有 Fiber 的调用。 Together 只在 `auto-approve` 缺失且已有其他预设匹配这组权限策略时追加。对于未记录预设的会话（包括使用自定义权限的旧会话），宿主仍保留原来的首个匹配项。配置钩子不写入 Profile。审查仍按预设 ID 路由并要求 `ask`；增加菜单项不改变沙箱，也不授予权限。内置 `auto` 和其他已安装审批处理器保持原有行为。

回归测试使用 Cordis Include 加载插件补丁和 Profile 覆盖，并挂载宿主权限服务，覆盖干净启动、已有预设、显式和隐式默认值，以及 `ask` 与 `never` 的路由差异。
