#!/bin/bash
set -euo pipefail

# ==============================================================================
# Kingfisher 本番デプロイスクリプト (deploy.command)
# ダブルクリックで修正内容入力ウィンドウを開き、「実行」から本番デプロイを実行します。
# ==============================================================================

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$REPO_DIR"

PROJECT_ID="kingfisher-paint-2026"
HOSTING_URL="https://kingfisher-paint-2026.web.app"

# Finder からの起動時は PATH が最小限なため、Node / Homebrew 等のパスを補完
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.nodenv/shims:$HOME/.asdf/shims:$PATH"
if [ -d "$HOME/.nvm/versions/node" ]; then
  LATEST_NVM="$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$LATEST_NVM" ]; then
    export PATH="$HOME/.nvm/versions/node/$LATEST_NVM/bin:$PATH"
  fi
fi

# 色付きログ出力
BLUE='\033[1;34m'
GREEN='\033[1;32m'
YELLOW='\033[1;33m'
RED='\033[1;31m'
NC='\033[0m'

log_step() { echo -e "\n${BLUE}▶ $1${NC}"; }
log_ok()   { echo -e "${GREEN}✔ $1${NC}"; }
log_warn() { echo -e "${YELLOW}⚠ $1${NC}"; }
log_err()  { echo -e "${RED}✖ $1${NC}"; }

notify_mac() {
  local title="$1"
  local message="$2"
  osascript -e "display notification \"${message//\"/\\\"}\" with title \"${title//\"/\\\"}\"" >/dev/null 2>&1 || true
}

TMP_JSON="$(mktemp /tmp/kingfisher_deploy.XXXXXX.json)"
cleanup() {
  rm -f "$TMP_JSON"
}
trap cleanup EXIT

on_error() {
  local exit_code=$?
  echo ""
  log_err "デプロイ処理の途中でエラーが発生しました (終了コード: ${exit_code})"
  notify_mac "Kingfisher デプロイ失敗" "エラーが発生しました。ターミナルのログを確認してください。"
  echo ""
  read -r -p "確認したら Enter キーを押して終了してください..." _
  exit "$exit_code"
}
trap on_error ERR

# 現在のバージョンと次の提案バージョンを取得
CURRENT_VER="$(node -p "require('./package.json').version" 2>/dev/null || echo "0.1.0")"
SUGGESTED_VER="$(node -e "
  const v = (process.argv[1] || '0.1.0').replace(/^v/, '');
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (m) console.log(m[1] + '.' + m[2] + '.' + (Number(m[3]) + 1));
  else console.log(v);
" "$CURRENT_VER" 2>/dev/null || echo "0.1.1")"

echo -e "${BLUE}====================================================${NC}"
echo -e "${BLUE}  Kingfisher 本番デプロイランチャー${NC}"
echo -e "${BLUE}  現在バージョン: v${CURRENT_VER}${NC}"
echo -e "${BLUE}====================================================${NC}"
echo "修正内容入力ウィンドウを起動しています..."

# GUI ウィンドウで Ver と修正内容を入力
python3 - "$TMP_JSON" "$CURRENT_VER" "$SUGGESTED_VER" <<'PYEOF'
import json
import os
import subprocess
import sys
import tkinter as tk
from tkinter import messagebox, scrolledtext

out_path, current_ver, suggested_ver = sys.argv[1], sys.argv[2], sys.argv[3]

BG_WIN = "#f1f5f9"
BG_INPUT = "#ffffff"
FG_TEXT = "#0f172a"
FG_SUB = "#475569"
BORDER_COLOR = "#cbd5e1"
ACCENT = "#2563eb"

root = tk.Tk()
root.title("Kingfisher 本番デプロイ")
root.geometry("620x540")
root.minsize(520, 440)
root.configure(bg=BG_WIN)

# 画面中央へ配置
root.update_idletasks()
w, h = 620, 540
x = (root.winfo_screenwidth() - w) // 2
y = (root.winfo_screenheight() - h) // 2
root.geometry(f"{w}x{h}+{x}+{y}")

# macOS でウィンドウを確実に最前面へ出す
root.lift()
root.attributes("-topmost", True)
try:
    subprocess.run(
        [
            "osascript",
            "-e",
            f'tell application "System Events" to set frontmost of the first process whose unix id is {os.getpid()} to true',
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
except Exception:
    pass
root.after(300, lambda: root.attributes("-topmost", False))

container = tk.Frame(root, padx=18, pady=14, bg=BG_WIN)
container.pack(fill="both", expand=True)

header = tk.Label(
    container,
    text="Kingfisher 本番デプロイ",
    font=("Hiragino Sans", 16, "bold"),
    bg=BG_WIN,
    fg=FG_TEXT,
    anchor="w",
)
header.pack(fill="x")

sub = tk.Label(
    container,
    text=f"現在のバージョン: v{current_ver}   /   デプロイ先: kingfisher-paint-2026",
    font=("Hiragino Sans", 11),
    bg=BG_WIN,
    fg=FG_SUB,
    anchor="w",
)
sub.pack(fill="x", pady=(2, 12))

# バージョン入力欄
ver_frame = tk.Frame(container, bg=BG_WIN)
ver_frame.pack(fill="x", pady=(0, 10))
tk.Label(
    ver_frame,
    text="Ver（バージョン）:",
    font=("Hiragino Sans", 12, "bold"),
    bg=BG_WIN,
    fg=FG_TEXT,
).pack(side="left")

ver_var = tk.StringVar(value=f"v{suggested_ver}")
ver_entry = tk.Entry(
    ver_frame,
    textvariable=ver_var,
    font=("Menlo", 12),
    width=22,
    bg=BG_INPUT,
    fg=FG_TEXT,
    insertbackground=FG_TEXT,
    selectbackground=ACCENT,
    selectforeground="#ffffff",
    relief="solid",
    bd=1,
    highlightthickness=1,
    highlightbackground=BORDER_COLOR,
    highlightcolor=ACCENT,
)
ver_entry.pack(side="left", padx=(8, 0))

# 修正内容入力欄
tk.Label(
    container,
    text="修正内容（要約をそのままコピペしてください）:",
    font=("Hiragino Sans", 12, "bold"),
    bg=BG_WIN,
    fg=FG_TEXT,
    anchor="w",
).pack(fill="x", pady=(0, 4))

notes_box = scrolledtext.ScrolledText(
    container,
    font=("Hiragino Sans", 12),
    height=11,
    wrap="word",
    undo=True,
    bg=BG_INPUT,
    fg=FG_TEXT,
    insertbackground=FG_TEXT,
    selectbackground=ACCENT,
    selectforeground="#ffffff",
    relief="solid",
    bd=1,
    highlightthickness=1,
    highlightbackground=BORDER_COLOR,
    highlightcolor=ACCENT,
    padx=8,
    pady=6,
)
notes_box.pack(fill="both", expand=True)
notes_box.focus_set()

# 実行オプション
opt_frame = tk.Frame(container, bg=BG_WIN)
opt_frame.pack(fill="x", pady=(10, 10))

run_test_var = tk.BooleanVar(value=True)
run_deploy_var = tk.BooleanVar(value=True)
run_git_var = tk.BooleanVar(value=True)

for text, var in [
    ("テスト・型チェック・ビルドを実行 (npm test / typecheck / build)", run_test_var),
    ("Firebase 本番デプロイ (Rules / Storage / Database / Functions / Hosting)", run_deploy_var),
    ("CHANGELOG 記録・Git コミット & GitHub へプッシュ (origin/main)", run_git_var),
]:
    tk.Checkbutton(
        opt_frame,
        text=text,
        variable=var,
        font=("Hiragino Sans", 11),
        bg=BG_WIN,
        fg=FG_TEXT,
        activebackground=BG_WIN,
        activeforeground=FG_TEXT,
        selectcolor=BG_INPUT,
        anchor="w",
    ).pack(fill="x")

result = {"confirmed": False}

def on_execute(event=None):
    ver = ver_var.get().strip()
    notes = notes_box.get("1.0", "end").strip()
    if not ver:
        messagebox.showwarning("入力エラー", "Ver（バージョン）を入力してください。", parent=root)
        ver_entry.focus_set()
        return
    if not notes:
        messagebox.showwarning("入力エラー", "修正内容を入力してください。", parent=root)
        notes_box.focus_set()
        return
    result["confirmed"] = True
    result["version"] = ver
    result["notes"] = notes
    result["run_test"] = bool(run_test_var.get())
    result["run_deploy"] = bool(run_deploy_var.get())
    result["run_git"] = bool(run_git_var.get())
    root.destroy()

def on_cancel(event=None):
    result["confirmed"] = False
    root.destroy()

btn_frame = tk.Frame(container, bg=BG_WIN)
btn_frame.pack(fill="x", pady=(4, 0))

hint = tk.Label(
    btn_frame,
    text="⌘ + Enter でも実行できます",
    font=("Hiragino Sans", 10),
    bg=BG_WIN,
    fg=FG_SUB,
)
hint.pack(side="left")

exec_btn = tk.Button(
    btn_frame,
    text="実行",
    command=on_execute,
    font=("Hiragino Sans", 12, "bold"),
    width=12,
    default="active",
)
exec_btn.pack(side="right", padx=(8, 0))

cancel_btn = tk.Button(
    btn_frame,
    text="キャンセル",
    command=on_cancel,
    font=("Hiragino Sans", 12),
    width=10,
)
cancel_btn.pack(side="right")

root.bind("<Command-Return>", on_execute)
root.bind("<Escape>", on_cancel)
root.protocol("WM_DELETE_WINDOW", on_cancel)

root.mainloop()

with open(out_path, "w", encoding="utf-8") as f:
    json.dump(result, f, ensure_ascii=False)
PYEOF

CONFIRMED="$(node -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(d.confirmed ? '1' : '0');" "$TMP_JSON")"
if [ "$CONFIRMED" != "1" ]; then
  echo ""
  log_warn "デプロイをキャンセルしました。"
  exit 0
fi

RAW_VER="$(node -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(d.version);" "$TMP_JSON")"
CLEAN_VER="${RAW_VER#v}"
DISPLAY_VER="v${CLEAN_VER}"
NOTES="$(node -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); process.stdout.write(d.notes);" "$TMP_JSON")"
RUN_TEST="$(node -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(d.run_test ? '1' : '0');" "$TMP_JSON")"
RUN_DEPLOY="$(node -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(d.run_deploy ? '1' : '0');" "$TMP_JSON")"
RUN_GIT="$(node -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(d.run_git ? '1' : '0');" "$TMP_JSON")"

echo ""
echo -e "${BLUE}--- 実行内容 ---${NC}"
echo "バージョン : ${DISPLAY_VER}"
echo "修正内容   :"
echo "$NOTES" | sed 's/^/  /'
echo ""

# 1. バージョン & CHANGELOG.md 更新
log_step "1/4 バージョン情報と CHANGELOG.md を更新中..."
node - "$TMP_JSON" <<'NODEEOF'
const fs = require('fs');
const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const cleanVer = String(data.version || '').trim().replace(/^v/i, '');
const displayVer = `v${cleanVer}`;
const notes = String(data.notes || '').trim();

// package.json が SemVer 形式なら version を更新
if (/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(cleanVer)) {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  pkg.version = cleanVer;
  fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n', 'utf8');
}

// CHANGELOG.md の先頭へ履歴を追記
const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
const entry = `## ${displayVer} (${stamp})\n\n${notes}\n\n`;

const changelogPath = 'CHANGELOG.md';
if (fs.existsSync(changelogPath)) {
  const existing = fs.readFileSync(changelogPath, 'utf8');
  if (existing.startsWith('# ')) {
    const firstNewline = existing.indexOf('\n');
    const head = existing.slice(0, firstNewline + 1);
    const body = existing.slice(firstNewline + 1).replace(/^\n+/, '');
    fs.writeFileSync(changelogPath, `${head}\n${entry}${body}`, 'utf8');
  } else {
    fs.writeFileSync(changelogPath, `# 更新履歴\n\n${entry}${existing}`, 'utf8');
  }
} else {
  fs.writeFileSync(changelogPath, `# 更新履歴\n\n${entry}`, 'utf8');
}
NODEEOF
log_ok "バージョン (${DISPLAY_VER}) と CHANGELOG.md を更新しました。"

# 2. テスト・型チェック・ビルド
if [ "$RUN_TEST" = "1" ]; then
  log_step "2/4 テスト・型チェック・本番ビルドを実行中..."
  npm test
  npm run typecheck
  npm run build
  npm --prefix functions run build
  log_ok "テスト・型チェック・ビルドがすべて完了しました。"
else
  log_warn "2/4 テスト・ビルドをスキップしました。"
fi

# 3. Firebase 本番デプロイ
if [ "$RUN_DEPLOY" = "1" ]; then
  log_step "3/4 Firebase 本番環境 (${PROJECT_ID}) へデプロイ中..."

  # Firebase ログイン確認
  if ! npx -y firebase-tools login:list 2>/dev/null | grep -q "@"; then
    log_warn "Firebase CLI に未ログインのためログインを開始します..."
    npx -y firebase-tools login
  fi

  echo "  -> Firestore / Storage / Realtime Database ルールをデプロイ..."
  npx -y firebase-tools deploy --only firestore:rules,storage,database --project "$PROJECT_ID"

  echo "  -> Cloud Functions をデプロイ..."
  npx -y firebase-tools deploy --only functions --force --project "$PROJECT_ID"

  echo "  -> Firebase Hosting をデプロイ..."
  npx -y firebase-tools deploy --only hosting --project "$PROJECT_ID"

  log_ok "Firebase 本番デプロイが完了しました (${HOSTING_URL})"
else
  log_warn "3/4 Firebase デプロイをスキップしました。"
fi

# 4. Git コミット & プッシュ
if [ "$RUN_GIT" = "1" ]; then
  log_step "4/4 Git コミット & GitHub へプッシュ中..."
  git add -A
  if ! git diff --cached --quiet; then
    COMMIT_MSG="$(printf "release: %s\n\n%s\n" "$DISPLAY_VER" "$NOTES")"
    git commit -m "$COMMIT_MSG"
    git push origin main
    log_ok "GitHub (origin/main) へのプッシュが完了しました。"
  else
    log_warn "コミット対象の変更がありませんでした。"
  fi
else
  log_warn "4/4 Git コミット & プッシュをスキップしました。"
fi

echo ""
echo -e "${GREEN}====================================================${NC}"
echo -e "${GREEN}  🎉 ${DISPLAY_VER} の本番デプロイが完了しました！${NC}"
echo -e "${GREEN}  URL: ${HOSTING_URL}${NC}"
echo -e "${GREEN}====================================================${NC}"
notify_mac "Kingfisher デプロイ完了" "${DISPLAY_VER} の本番デプロイが完了しました。"

echo ""
read -r -p "確認したら Enter キーを押して終了してください..." _
