import { Monitor, Moon, Sun } from "lucide-react";
import { create } from "zustand";
import { useI18n } from "../i18n";

const options = [
  { value: "light", label: "浅色", icon: Sun },
  { value: "dark", label: "深色", icon: Moon },
  { value: "system", label: "跟随系统", icon: Monitor },
] as const;

type Theme = (typeof options)[number]["value"];
const root = document.documentElement;
const initial = root.style.colorScheme;
const useTheme = create<{ theme: Theme; select: (theme: Theme) => void }>((set) => ({
  theme: initial === "light" || initial === "dark" ? initial : "system",
  select(theme) {
    root.style.colorScheme = theme === "system" ? "" : theme;
    set({ theme });
    try {
      localStorage.setItem("resin.webui.theme", theme);
    } catch {
      // The choice still applies for this page.
    }
  },
}));

export function ThemeSwitcher() {
  const { t } = useI18n();
  const { theme, select } = useTheme();

  return (
    <div className="theme-switch" role="group" aria-label={t("外观主题")}>
      {options.map(({ value, label, icon: Icon }) => (
        <button
          type="button"
          key={value}
          aria-label={t(label)}
          aria-pressed={theme === value}
          title={t(label)}
          onClick={() => select(value)}
        >
          <Icon size={15} aria-hidden="true" />
          <span>{t(value === "system" ? "自动" : label)}</span>
        </button>
      ))}
    </div>
  );
}
