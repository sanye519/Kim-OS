#!/usr/bin/env bash
set -euo pipefail

# Kim OS — macOS / Linux 一键环境初始化脚本
# 注意：可选扩展、MCP 与技能均不会强制安装，按需在「设置 → 插件选配」启用即可。

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

RUN_CHECK=0
RUN_START=0
for arg in "$@"; do
  case "$arg" in
    --check) RUN_CHECK=1 ;;
    --start) RUN_START=1 ;;
    -h|--help)
      cat <<'EOF'
用法: ./setup.sh [--check] [--start]
  --check   安装完成后运行轻量冒烟检查 (npm run check)
  --start   配置完成后直接启动服务
EOF
      exit 0
      ;;
  esac
done

echo ""
echo "============================================"
echo "  Kim OS — macOS/Linux 一键配置"
echo "============================================"
echo ""

if ! command -v node >/dev/null 2>&1; then
  echo "[X] 未检测到 Node.js（需要 >= 20.0.0）。"
  if [[ "$(uname -s)" == "Darwin" ]]; then
    echo "    macOS 推荐使用 Homebrew 安装：brew install node"
  else
    echo "    Linux 推荐使用 nvm 或发行版 NodeSource 安装 Node.js 24 LTS（最低要求 >= 20）。"
  fi
  exit 1
fi

NODE_VER="$(node -v)"
NODE_MAJOR="${NODE_VER#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || (( NODE_MAJOR < 20 )); then
  echo "[X] 当前 Node.js 版本为 ${NODE_VER}，最低要求 v20.0.0。"
  exit 1
fi
echo "[OK] Node.js ${NODE_VER} ($(command -v node))"

echo "[..] 正在安装根目录与前端构建依赖（仅核心运行时，不强制安装外部插件与 Skills）..."
npm install --no-audit --no-fund
if [[ -f web/package.json ]]; then
  npm --prefix web install --no-audit --no-fund
fi
echo "[OK] npm 依赖安装完成"

if [[ ! -f .env && -f .env.example ]]; then
  cp .env.example .env
  echo "[OK] 已从 .env.example 生成默认 .env（可根据需要调整端口/代理/数据目录）"
elif [[ -f .env ]]; then
  echo "[OK] 检测到已有 .env，保留现有本机配置"
fi

chmod +x "$ROOT_DIR/setup.sh" "$ROOT_DIR/run.sh" 2>/dev/null || true

if command -v agy >/dev/null 2>&1; then
  echo "[OK] 检测到 Antigravity CLI: $(command -v agy)"
else
  echo "[!] 未在 PATH 中检测到 agy CLI（反重力模型内核）。"
  echo "    若需调用官方 Antigravity 模型，请运行官方安装命令："
  echo "      curl -fsSL https://antigravity.google/cli/install.sh | sh"
fi

if command -v kimi >/dev/null 2>&1; then
  echo "[OK] 检测到 Kimi Code CLI: $(command -v kimi)"
else
  echo "[!] 未在 PATH 中检测到 kimi CLI（第三方供应商模型内核）。"
  echo "    若需接入 DeepSeek / Kimi / MiniMax / OpenAI / Anthropic 等第三方 API，请安装："
  echo "      npm i -g @moonshot-ai/kimi-code@latest"
fi

if [[ "$(uname -s)" == "Darwin" ]]; then
  if command -v swiftc >/dev/null 2>&1; then
    echo "[OK] 检测到 Swift 编译器 ($(command -v swiftc))，支持桌面截屏助手与苹果 Vision 离线 OCR"
  else
    echo "[!] 未检测到 swiftc，如需使用桌面截屏助手与离线 OCR，可执行 xcode-select --install"
  fi
fi

if (( RUN_CHECK == 1 )); then
  echo "[..] 正在运行轻量结构与接口冒烟检查 (npm run check:fast)..."
  npm run check:fast
  echo "[OK] 轻量冒烟检查通过"
fi

echo ""
echo "初始化完成！常用启动方式："
echo "  直接启动：      npm start"
echo "  守护进程启动：  ./run.sh --daemon"
echo "  前台守护启动：  ./run.sh"
echo "  工作台地址：    http://127.0.0.1:7791/"
echo ""
echo "提示：可选扩展、MCP 与技能均保持解耦按需配置，启动后可在「设置 → 插件选配」按需启用。"
echo ""

if (( RUN_START == 1 )); then
  exec ./run.sh
fi
