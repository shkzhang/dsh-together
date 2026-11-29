# DSH Together · 一键发布与站点说明

## 一键推送 GitHub + 发布 GitHub Release + 发布 npm

仓库内置零外部 CLI 依赖的一键发布脚本 [`scripts/release.mjs`](../scripts/release.mjs)，在同一流程中完成**类型检查、构建产物、打包 `.tgz`、推送 GitHub 代码与 Tag、创建/更新 GitHub Release 并上传 `.tgz` 安装包、以及发布同一个 `.tgz` 到 npm（`dsh-harness-together`）**。

在插件目录 `plugins/dsh-together` 下执行：

```sh
# 1. 最常用：代码已 git commit 后，自动递增 patch 版本并一键推送 GitHub + Release + npm
pnpm run release

# 2. 如果工作区还有未提交修改，一条命令连同提交一起发布：
pnpm run release -- -m "feat: 更新模型信息卡与设置样式"

# 3. 指定递增 minor / major 或指定精确版本号：
pnpm run release -- minor
pnpm run release -- 0.2.0

# 4. 传入 npm 二次验证动态口令（OTP），或仅发部分渠道：
pnpm run release -- --otp=123456
pnpm run release -- --skip-npm              # 仅推送 GitHub + 发 GitHub Release
pnpm run release -- --skip-github-release   # 仅推送 GitHub + 发 npm

# 5. 预演检查（只跑类型检查、构建和打包预览，不修改远端）：
pnpm run release -- --dry-run
```

### 断点续发保护

如果某次发布时 GitHub 代码和 GitHub Release 已经成功，但最后一步 `npm publish` 因浏览器二次验证未及时点击而中断，**无需修改版本号**——直接再次运行 `pnpm run release`，脚本会自动识别当前 `HEAD` 已对齐 `v<version>` 且 npm 尚未收录该版本，直接跳过升版并补完 `npm publish`。

---

## 项目官网（GitHub Pages）预览与自动部署

- **本地预览**：在插件根目录执行 `python3 -m http.server 8765 --bind 127.0.0.1 --directory site`，浏览器打开 `http://127.0.0.1:8765/`（默认简体中文首页，英文页为 `/en.html`）。
- **自动部署**：每次向 `main` 推送修改时，[`.github/workflows/pages.yml`](../.github/workflows/pages.yml) 会自动将 `site/` 构建部署至 `https://shkzhang.github.io/dsh-together/`，并把 `<!-- repository-links -->` 占位符注入为当前仓库源码与参考文档地址。
