#!/usr/bin/env bash
# 把其他 AI 改完交回来的 zip（或解压后的文件夹）放进一个新分支，方便对比和合并。
# 用法：bash tools/sync-back.sh <返回的zip或文件夹> <名字，例如 gpt-quiz>
# 做的事：
#   1. 从 zip 里的 BASE_COMMIT.txt 找到当初打包的那个版本，在它上面开分支 ai/<名字>
#   2. 用 AI 交回的文件覆盖，提交一次
#   3. 打印改了哪些文件；你检查没问题后再合并进 main
# 不会动你当前分支的任何东西。
set -euo pipefail
src="${1:?用法：bash tools/sync-back.sh <zip或文件夹> <名字>}"
name="${2:?请给这次改动起个名字，例如 gpt-quiz}"
root="$(git rev-parse --show-toplevel)"; cd "$root"
if [ -n "$(git status --porcelain)" ]; then echo "❌ 当前有没提交的改动，先提交或 git stash"; exit 1; fi
work=$(mktemp -d)
if [ -d "$src" ]; then cp -a "$src"/. "$work"/; else unzip -q "$src" -d "$work"; fi
# zip 里如果多包了一层文件夹，自动进去
if [ ! -f "$work/index.html" ]; then
  inner=$(find "$work" -maxdepth 3 -name index.html -not -path '*/download/*' -not -path '*tingkeben-update*' | head -1)
  [ -n "$inner" ] || { echo "❌ 找不到 index.html，确定是听课本的包吗？"; exit 1; }
  work="$(dirname "$inner")"
fi
base=$(head -1 "$work/BASE_COMMIT.txt" 2>/dev/null || true)
if [ -z "$base" ] || ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  echo "⚠️  没有可用的 BASE_COMMIT.txt，就以 main 为底（对比可能会多出无关差异）"
  base=$(git rev-parse main)
fi
back=$(git rev-parse --abbrev-ref HEAD)
branch="ai/$name"
git switch -c "$branch" "$base"
# 下面要先删光再拷贝：中途出错的话退回原来的分支，别停在一个文件全被删掉的分支上
# （开头已经确认过没有未提交的改动，所以这里 reset 不会丢东西）
# git clean 清掉已经拷进来的新文件（开头确认过工作区是干净的，所以这些都是这次拷进来的；被 .gitignore 忽略的文件不动）
trap 'trap - ERR; git reset -q --hard HEAD || true; git clean -fdq || true; if git switch -q "$back"; then git branch -D "$branch" >/dev/null 2>&1 || true; echo "❌ 中途出错了，已退回 $back，分支 $branch 已删掉。"; else echo "❌ 中途出错了，而且没能退回 $back，现在停在 $branch，请手动处理。"; fi' ERR
# 用 AI 的版本整体替换（删掉的文件也会体现出来），但保留 .git
git ls-files -z | xargs -0 rm -f
rm -f "$work/BASE_COMMIT.txt"
find "$work" -name '.DS_Store' -delete; rm -rf "$work/__MACOSX"
cp -a "$work"/. "$root"/
git add -A
git commit -q -m "AI 改动：$name（基于 ${base:0:7}）" || { echo "没有任何变化"; git switch -q "$back"; git branch -D "$branch"; exit 0; }
trap - ERR
echo; echo "===== 改动的文件 ====="; git diff --stat "$base" HEAD
git switch -q "$back"
cat <<TXT

✅ 已放进分支 $branch，你当前分支没变。接下来：
  看具体改了什么：  git diff $back...$branch
  本地试跑：        git switch $branch && python3 -m http.server 8000
  没问题就合并：    git switch main && git merge $branch
  推到 GitHub：     git push origin main
  不要了：          git branch -D $branch
TXT
