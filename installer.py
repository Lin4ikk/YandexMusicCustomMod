from __future__ import annotations

import os
import sys
import threading
import tkinter as tk
from pathlib import Path
from tkinter import filedialog, messagebox, ttk

import ym_mod

BG_ROOT = "#0B0F17"
BG_CARD = "#111827"
BG_INPUT = "#0F172A"
BORDER = "#1F2937"
FG_TEXT = "#F3F4F6"
FG_MUTED = "#9CA3AF"
ACCENT = "#4A9EFF"
ACCENT_HOVER = "#3B82F6"
SUCCESS = "#34D399"
WARN = "#FBBF24"
ERROR = "#F87171"


def enable_windows_dpi_awareness():
    if sys.platform != "win32":
        return
    try:
        import ctypes
        ctypes.windll.shcore.SetProcessDpiAwareness(1)
    except Exception:
        try:
            import ctypes
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


def default_custom_dest() -> str:
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home())
        return str(Path(base) / "Programs" / "YMStudioMod")
    if sys.platform == "darwin":
        return str(Path.home() / "Applications" / "YandexMusicStudioMod.app" / "Contents")
    return str(Path.home() / ".local" / "share" / "YMStudioMod")


class InstallerApp:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.root.title("YM Studio Mod — Установщик")
        self.root.configure(bg=BG_ROOT)
        self.root.geometry("720x690")
        self.root.minsize(650, 620)

        self.busy = False
        self.repo_dir = ym_mod.get_repo_root()
        bundled_fonts, _ = ym_mod.collect_bundled_fonts(self.repo_dir)
        self.bundled_font_count = len(bundled_fonts)

        detected = ym_mod.discover_installations()
        initial_src = str(detected[0]) if detected else ""

        self.source_var = tk.StringVar(value=initial_src)
        self.mode_var = tk.StringVar(value="inplace")
        self.dest_var = tk.StringVar(value=default_custom_dest())
        self.subfolder_var = tk.BooleanVar(value=False)
        self.launch_var = tk.BooleanVar(value=True)
        self.shortcut_var = tk.BooleanVar(value=False)
        self.fonts_var = tk.BooleanVar(value=self.bundled_font_count > 0)

        self._configure_styles()
        self._build_ui()

        self.source_var.trace_add("write", lambda *_: self._refresh_state())
        self.mode_var.trace_add("write", lambda *_: self._refresh_state())
        self.dest_var.trace_add("write", lambda *_: self._refresh_state())
        self.subfolder_var.trace_add("write", lambda *_: self._refresh_state())

        self._refresh_state()
        if initial_src:
            self._append_log(f"Автоматически найден клиент: {initial_src}")
        else:
            self._append_log(
                "Клиент не найден автоматически. Укажите путь до установленной Яндекс Музыки выше."
            )

    def _configure_styles(self):
        style = ttk.Style(self.root)
        try:
            style.theme_use("clam")
        except Exception:
            pass
        style.configure(
            "YM.Horizontal.TProgressbar",
            troughcolor=BG_INPUT,
            background=ACCENT,
            bordercolor=BORDER,
            lightcolor=ACCENT,
            darkcolor=ACCENT,
            thickness=8,
        )

    def _make_card(self, parent: tk.Widget, title: str) -> tk.Frame:
        outer = tk.Frame(
            parent,
            bg=BG_CARD,
            highlightbackground=BORDER,
            highlightthickness=1,
            padx=14,
            pady=12,
        )
        outer.pack(fill="x", pady=(0, 10))
        tk.Label(
            outer,
            text=title,
            bg=BG_CARD,
            fg=FG_TEXT,
            font=("Segoe UI", 10, "bold"),
            anchor="w",
        ).pack(fill="x", pady=(0, 6))
        return outer

    def _make_btn(
        self,
        parent: tk.Widget,
        text: str,
        command,
        *,
        primary: bool = False,
        width: int | None = None,
    ) -> tk.Button:
        bg = ACCENT if primary else "#1F2937"
        abg = ACCENT_HOVER if primary else "#374151"
        fg = "#FFFFFF"
        btn = tk.Button(
            parent,
            text=text,
            command=command,
            bg=bg,
            fg=fg,
            activebackground=abg,
            activeforeground=fg,
            disabledforeground="#6B7280",
            relief="flat",
            bd=0,
            padx=12,
            pady=6,
            cursor="hand2",
            font=("Segoe UI", 9, "bold" if primary else "normal"),
        )
        if width is not None:
            btn.configure(width=width)
        return btn

    def _build_ui(self):
        container = tk.Frame(self.root, bg=BG_ROOT, padx=18, pady=16)
        container.pack(fill="both", expand=True)

        # Header
        hdr = tk.Frame(container, bg=BG_ROOT)
        hdr.pack(fill="x", pady=(0, 12))
        tk.Label(
            hdr,
            text="YM Studio Mod — Установщик",
            bg=BG_ROOT,
            fg=FG_TEXT,
            font=("Segoe UI", 15, "bold"),
            anchor="w",
        ).pack(fill="x")
        tk.Label(
            hdr,
            text="Укажите путь до установленной Яндекс Музыки и выберите, куда установить модифицированный клиент.",
            bg=BG_ROOT,
            fg=FG_MUTED,
            font=("Segoe UI", 9),
            anchor="w",
            wraplength=670,
            justify="left",
        ).pack(fill="x", pady=(2, 0))

        # Card 1: Source Yandex Music path
        c1 = self._make_card(container, "1. Укажите путь до Яндекс Музыки (исходный клиент)")
        default_hint = (
            "%LOCALAPPDATA%\\Programs\\YandexMusic"
            if sys.platform == "win32"
            else "/opt/Яндекс Музыка"
        )
        tk.Label(
            c1,
            text=f"Обычно обычный клиент установлен в {default_hint} (можно выбрать папку, resources или .exe):",
            bg=BG_CARD,
            fg=FG_MUTED,
            font=("Segoe UI", 9),
            anchor="w",
            wraplength=650,
            justify="left",
        ).pack(fill="x", pady=(0, 6))

        src_row = tk.Frame(c1, bg=BG_CARD)
        src_row.pack(fill="x")
        self.src_entry = tk.Entry(
            src_row,
            textvariable=self.source_var,
            bg=BG_INPUT,
            fg=FG_TEXT,
            insertbackground=FG_TEXT,
            relief="flat",
            highlightbackground=BORDER,
            highlightthickness=1,
            font=("Segoe UI", 10),
        )
        self.src_entry.pack(side="left", fill="x", expand=True, ipady=5, padx=(0, 8))
        self.btn_detect = self._make_btn(src_row, "Найти", self._auto_detect_source)
        self.btn_detect.pack(side="left", padx=(0, 6))
        self.btn_src_browse = self._make_btn(src_row, "Обзор...", self._browse_source)
        self.btn_src_browse.pack(side="left")

        self.src_status_lbl = tk.Label(
            c1,
            text="",
            bg=BG_CARD,
            fg=FG_MUTED,
            font=("Segoe UI", 9),
            anchor="w",
            wraplength=650,
            justify="left",
        )
        self.src_status_lbl.pack(fill="x", pady=(6, 0))

        # Card 2: Destination path
        c2 = self._make_card(container, "2. Куда установить мод")

        tk.Radiobutton(
            c2,
            text="Поверх выбранной Яндекс Музыки (оригинал сохранится в app.asar.backup для отката)",
            variable=self.mode_var,
            value="inplace",
            bg=BG_CARD,
            fg=FG_TEXT,
            selectcolor=BG_INPUT,
            activebackground=BG_CARD,
            activeforeground=FG_TEXT,
            font=("Segoe UI", 9),
            anchor="w",
        ).pack(fill="x")

        tk.Radiobutton(
            c2,
            text="Установить в другую папку (выбрать директорию — оригинал останется нетронутым)",
            variable=self.mode_var,
            value="custom",
            bg=BG_CARD,
            fg=FG_TEXT,
            selectcolor=BG_INPUT,
            activebackground=BG_CARD,
            activeforeground=FG_TEXT,
            font=("Segoe UI", 9),
            anchor="w",
        ).pack(fill="x", pady=(4, 6))

        dst_row = tk.Frame(c2, bg=BG_CARD)
        dst_row.pack(fill="x")
        self.dst_entry = tk.Entry(
            dst_row,
            textvariable=self.dest_var,
            bg=BG_INPUT,
            fg=FG_TEXT,
            disabledbackground="#0B1120",
            disabledforeground="#6B7280",
            insertbackground=FG_TEXT,
            relief="flat",
            highlightbackground=BORDER,
            highlightthickness=1,
            font=("Segoe UI", 10),
        )
        self.dst_entry.pack(side="left", fill="x", expand=True, ipady=5, padx=(0, 8))
        self.btn_dst_browse = self._make_btn(dst_row, "Обзор...", self._browse_dest)
        self.btn_dst_browse.pack(side="left")

        self.chk_subfolder = tk.Checkbutton(
            c2,
            text="Создать подпапку YMStudioMod внутри выбранной папки",
            variable=self.subfolder_var,
            bg=BG_CARD,
            fg=FG_MUTED,
            selectcolor=BG_INPUT,
            activebackground=BG_CARD,
            activeforeground=FG_TEXT,
            font=("Segoe UI", 9),
            anchor="w",
        )
        self.chk_subfolder.pack(fill="x", pady=(6, 0))

        self.effective_dest_lbl = tk.Label(
            c2,
            text="",
            bg=BG_CARD,
            fg=ACCENT,
            font=("Segoe UI", 9),
            anchor="w",
            wraplength=650,
            justify="left",
        )
        self.effective_dest_lbl.pack(fill="x", pady=(4, 0))

        # Card 3: Options & Progress & Log
        c3 = self._make_card(container, "3. Параметры и установка")

        opts_row = tk.Frame(c3, bg=BG_CARD)
        opts_row.pack(fill="x")

        tk.Checkbutton(
            opts_row,
            text="Запустить клиент после установки",
            variable=self.launch_var,
            bg=BG_CARD,
            fg=FG_TEXT,
            selectcolor=BG_INPUT,
            activebackground=BG_CARD,
            activeforeground=FG_TEXT,
            font=("Segoe UI", 9),
        ).pack(side="left", padx=(0, 14))

        if sys.platform == "win32":
            tk.Checkbutton(
                opts_row,
                text="Ярлык на Рабочем столе",
                variable=self.shortcut_var,
                bg=BG_CARD,
                fg=FG_TEXT,
                selectcolor=BG_INPUT,
                activebackground=BG_CARD,
                activeforeground=FG_TEXT,
                font=("Segoe UI", 9),
            ).pack(side="left", padx=(0, 14))

        fonts_text = (
            f"Вшить шрифты из assets/fonts ({self.bundled_font_count})"
            if self.bundled_font_count
            else "Вшить шрифты (папка пуста — системные шрифты)"
        )
        self.chk_fonts = tk.Checkbutton(
            c3,
            text=fonts_text,
            variable=self.fonts_var,
            state="normal" if self.bundled_font_count else "disabled",
            bg=BG_CARD,
            fg=FG_MUTED,
            selectcolor=BG_INPUT,
            activebackground=BG_CARD,
            activeforeground=FG_TEXT,
            disabledforeground="#6B7280",
            font=("Segoe UI", 9),
            anchor="w",
        )
        self.chk_fonts.pack(fill="x", pady=(4, 8))

        self.progress = ttk.Progressbar(c3, style="YM.Horizontal.TProgressbar", mode="indeterminate")
        self.progress.pack(fill="x", pady=(0, 8))

        self.log_box = tk.Text(
            c3,
            height=7,
            bg=BG_INPUT,
            fg="#D1D5DB",
            relief="flat",
            highlightbackground=BORDER,
            highlightthickness=1,
            font=("Consolas", 9),
            state="disabled",
            wrap="word",
        )
        self.log_box.pack(fill="both", expand=True)

        # Action footer
        actions = tk.Frame(container, bg=BG_ROOT)
        actions.pack(fill="x", pady=(4, 0))
        self.btn_install = self._make_btn(
            actions, "Установить / Обновить мод", self._on_install, primary=True
        )
        self.btn_install.pack(side="left", padx=(0, 8))
        self.btn_restore = self._make_btn(actions, "Восстановить оригинал", self._on_restore)
        self.btn_restore.pack(side="left")
        self._make_btn(actions, "Выход", self.root.destroy).pack(side="right")

    def _append_log(self, msg: str):
        def _write():
            self.log_box.configure(state="normal")
            self.log_box.insert("end", msg.rstrip() + "\n")
            self.log_box.see("end")
            self.log_box.configure(state="disabled")

        if threading.current_thread() is threading.main_thread():
            _write()
        else:
            self.root.after(0, _write)

    def _effective_dest_path(self) -> Path | None:
        if self.mode_var.get() == "inplace":
            raw = self.source_var.get().strip()
            if not raw:
                return None
            return ym_mod.normalize_client_dir(raw)

        raw_dst = self.dest_var.get().strip()
        if not raw_dst:
            return None
        p = Path(raw_dst.strip('"').strip("'")).expanduser().resolve()
        if self.subfolder_var.get() and p.name.lower() != "ymstudiomod":
            p = p / "YMStudioMod"
        return p

    def _refresh_state(self):
        is_custom = self.mode_var.get() == "custom"
        state_dst = "normal" if (is_custom and not self.busy) else "disabled"
        self.dst_entry.configure(state=state_dst)
        self.btn_dst_browse.configure(state="normal" if (is_custom and not self.busy) else "disabled")
        self.chk_subfolder.configure(state="normal" if (is_custom and not self.busy) else "disabled")

        src_raw = self.source_var.get().strip()
        src_valid = False
        if not src_raw:
            self.src_status_lbl.configure(
                text="✗ Укажите путь к папке с установленной Яндекс Музыкой (resources/app.asar).",
                fg=WARN,
            )
        else:
            meta = ym_mod.inspect_client_dir(src_raw)
            if meta["valid"]:
                src_valid = True
                info = meta["info"]
                kind = (
                    "YM Studio Mod"
                    if info["has_mod"]
                    else ("Сторонний мод" if info["has_legacy_mod"] else "Оригинал")
                )
                bkp_txt = "бэкап есть" if meta["has_backup"] else "бэкап будет создан"
                self.src_status_lbl.configure(
                    text=f"✓ Найден клиент: {info['name']} v{info['version']} ({kind}, {bkp_txt})",
                    fg=SUCCESS,
                )
            else:
                self.src_status_lbl.configure(text=f"✗ {meta['error']}", fg=ERROR)

        eff_dest = self._effective_dest_path()
        dest_valid = eff_dest is not None
        dest_err = ""
        if eff_dest and is_custom and src_valid:
            src_dir = ym_mod.normalize_client_dir(src_raw)
            if len(eff_dest.parts) <= 1:
                dest_valid = False
                dest_err = "Выберите конкретную папку, а не корень диска."
            elif eff_dest != src_dir and (
                eff_dest.is_relative_to(src_dir) or src_dir.is_relative_to(eff_dest)
            ):
                dest_valid = False
                dest_err = "Нельзя устанавливать внутрь папки исходного клиента."

        if is_custom:
            if dest_err:
                self.effective_dest_lbl.configure(text=f"✗ {dest_err}", fg=ERROR)
            elif eff_dest:
                self.effective_dest_lbl.configure(text=f"Итоговый путь установки: {eff_dest}", fg=ACCENT)
            else:
                self.effective_dest_lbl.configure(text="Укажите папку, куда установить мод.", fg=WARN)
        else:
            self.effective_dest_lbl.configure(
                text=(
                    f"Мод будет установлен в: {eff_dest}"
                    if eff_dest
                    else "Сначала укажите путь до Яндекс Музыки выше."
                ),
                fg=FG_MUTED,
            )

        self.btn_install.configure(
            state="normal" if (not self.busy and src_valid and dest_valid) else "disabled"
        )
        can_restore = False
        if not self.busy and eff_dest:
            dst_meta = ym_mod.inspect_client_dir(eff_dest)
            can_restore = bool(dst_meta.get("valid") and dst_meta.get("has_backup"))
        self.btn_restore.configure(state="normal" if can_restore else "disabled")
        self.btn_src_browse.configure(state="disabled" if self.busy else "normal")
        self.btn_detect.configure(state="disabled" if self.busy else "normal")

    def _auto_detect_source(self):
        found = ym_mod.discover_installations()
        if found:
            self.source_var.set(str(found[0]))
            self._append_log(f"Найден клиент: {found[0]}")
        else:
            messagebox.showinfo(
                "Автопоиск",
                "Не удалось автоматически найти Яндекс Музыку в стандартных папках.\n"
                "Нажмите «Обзор...» и выберите папку, куда установлена Яндекс Музыка.",
            )

    def _browse_source(self):
        initial = self.source_var.get().strip() or os.environ.get("LOCALAPPDATA") or str(Path.home())
        if not Path(initial).exists():
            initial = str(Path.home())
        chosen = filedialog.askdirectory(
            title="Выберите папку с установленной Яндекс Музыкой",
            initialdir=initial,
        )
        if chosen:
            normalized = ym_mod.normalize_client_dir(chosen)
            self.source_var.set(str(normalized))

    def _browse_dest(self):
        initial = self.dest_var.get().strip() or os.environ.get("LOCALAPPDATA") or str(Path.home())
        p_init = Path(initial)
        while not p_init.exists() and p_init.parent != p_init:
            p_init = p_init.parent
        chosen = filedialog.askdirectory(
            title="Выберите папку, куда установить мод",
            initialdir=str(p_init),
        )
        if chosen:
            self.dest_var.set(chosen)

    def _set_busy(self, busy: bool):
        self.busy = busy
        if busy:
            self.progress.start(12)
        else:
            self.progress.stop()
        self._refresh_state()

    def _on_install(self):
        src = self.source_var.get().strip()
        dst = self._effective_dest_path()
        if not src or not dst:
            return
        use_custom = self.mode_var.get() == "custom"
        launch = bool(self.launch_var.get())
        shortcut = bool(self.shortcut_var.get())
        include_fonts = bool(self.fonts_var.get())

        self._set_busy(True)
        self._append_log("--- Начало установки ---")

        def worker():
            try:
                res = ym_mod.install_mod(
                    source_dir=src,
                    dest_dir=dst if use_custom else None,
                    launch=launch,
                    create_shortcut=shortcut,
                    include_fonts=include_fonts,
                    log_cb=self._append_log,
                    repo_dir=self.repo_dir,
                )
                self.root.after(0, lambda: self._finish_install(res))
            except Exception as exc:
                self.root.after(0, lambda e=exc: self._finish_error("Ошибка установки", e))

        threading.Thread(target=worker, daemon=True).start()

    def _finish_install(self, res: dict):
        self._set_busy(False)
        messagebox.showinfo(
            "Установка завершена",
            f"YM Studio Mod успешно установлен!\n\n"
            f"Папка установки:\n{res['dest_dir']}\n\n"
            f"Размер ASAR: {res['old_mb']:.2f} MB → {res['new_mb']:.2f} MB\n"
            f"Открыть настройки мода в приложении: кнопка «Тюнинг мода» или Ctrl + M.",
        )

    def _on_restore(self):
        dst = self._effective_dest_path()
        if not dst:
            return
        if not messagebox.askyesno(
            "Восстановление оригинала",
            f"Восстановить оригинальный app.asar из app.asar.backup в папке:\n{dst}?",
        ):
            return

        launch = bool(self.launch_var.get())
        self._set_busy(True)
        self._append_log("--- Восстановление оригинала ---")

        def worker():
            try:
                restored = ym_mod.restore_mod(
                    target_dir=dst,
                    launch=launch,
                    log_cb=self._append_log,
                )
                self.root.after(0, lambda: self._finish_restore(restored))
            except Exception as exc:
                self.root.after(0, lambda e=exc: self._finish_error("Ошибка отката", e))

        threading.Thread(target=worker, daemon=True).start()

    def _finish_restore(self, restored_dir: Path):
        self._set_busy(False)
        messagebox.showinfo(
            "Готово",
            f"Оригинальный app.asar успешно восстановлен в:\n{restored_dir}",
        )

    def _finish_error(self, title: str, exc: Exception):
        self._set_busy(False)
        self._append_log(f"[ОШИБКА] {exc}")
        messagebox.showerror(title, str(exc))


def main() -> int:
    ym_mod.setup_utf8_console()
    enable_windows_dpi_awareness()
    root = tk.Tk()
    InstallerApp(root)
    root.mainloop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
