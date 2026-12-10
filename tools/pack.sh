#!/usr/bin/env bash
# 把当前代码打包成 zip，发给其他 AI。
# 用法：bash tools/pack.sh            → 生成 ../tingkeben-<构建号>-<提交>.zip
# zip 里会带一个 BASE_COMMIT.txt，记下是从哪个版本打出来的，以后合并回来靠它。
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
if [ -n "$(git status --porcelain)" ]; then
  echo "⚠️  还有没提交的改动，zip 里会包含它们，但 BASE_COMMIT 只记录上一次提交。建议先提交再打包。"
fi
commit=$(git rev-parse --short HEAD)
build=$(sed -n "s/.*const V = '\([0-9]*\)'.*/\1/p" sw.js)
out="${1:-../tingkeben-${build}-${commit}.zip}"
tmp=$(mktemp -d)
git archive --format=tar HEAD | tar -x -C "$tmp"
# 带上没提交的改动（如果有）
# （以前用 cp --parents，macOS 自带的 cp 没有这个参数，错误又被吞了，结果没提交的改动悄悄漏掉）
git ls-files -m -o --exclude-standard -z | while IFS= read -r -d '' f; do
  [ -f "$f" ] || continue
  mkdir -p "$tmp/$(dirname "$f")"
  cp "$f" "$tmp/$f"
done
cat > "$tmp/BASE_COMMIT.txt" <<TXT
$(git rev-parse HEAD)
构建号 $build
打包时间 $(date '+%Y-%m-%d %H:%M')
请先读 CLAUDE.md。交回时保留这个文件。
TXT
rm -f "$out"
(cd "$tmp" && zip -qr -X - .) > "$out"
rm -rf "$tmp"
echo "✅ 已打包：$(cd "$(dirname "$out")" && pwd)/$(basename "$out")"
