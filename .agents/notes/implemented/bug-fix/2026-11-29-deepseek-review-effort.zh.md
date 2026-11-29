# 将官方 DeepSeek 审查与聊天思考档位分开

Together 的单次审查不会传入会话模型或思考档位。请求没有指定档位时，官方 DeepSeek 适配器使用部署默认值并发出开启思考的 Messages 请求。Windows 审计记录显示，自动选中的 Flash 审查模型报 `Invalid input at thinking`。Together 现在为官方适配器指定 `off`，使请求关闭思考且不发送思考强度字段。兼容和自定义路由仍使用各自的适配器默认值。审查出错仍按配置回落；有效的放行或拒绝结果不会触发重试。
