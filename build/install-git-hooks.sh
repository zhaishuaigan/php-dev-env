#!/bin/sh
# 安装 Git 钩子：每次 commit 后自动推送到 origin
# 用法：在仓库根目录执行  sh build/install-git-hooks.sh
set -e

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "请在 Git 仓库根目录执行此脚本"
  exit 1
fi

hook_dir=$(git rev-parse --git-path hooks)
mkdir -p "$hook_dir"

cat > "$hook_dir/post-commit" << 'EOF'
#!/bin/sh
# 每次 commit 后自动推送当前分支到 origin
branch=$(git rev-parse --abbrev-ref HEAD)
if git remote get-url origin >/dev/null 2>&1; then
  echo "[auto-push] 正在推送 $branch 到 origin..."
  git push origin "$branch" >/dev/null 2>&1 && echo "[auto-push] 推送完成" || echo "[auto-push] 推送失败，请手动执行 git push"
fi
EOF
chmod +x "$hook_dir/post-commit"
echo "已安装 post-commit 自动推送钩子：$hook_dir/post-commit"
