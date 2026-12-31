/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/**/*.{html,ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // RGB channels retain Tailwind's /opacity modifiers in both color modes.
        bg: { primary: 'rgb(var(--canvas-rgb) / <alpha-value>)', secondary: 'rgb(var(--surface-rgb) / <alpha-value>)', tertiary: 'rgb(var(--control-rgb) / <alpha-value>)', hover: 'rgb(var(--hover-rgb) / <alpha-value>)' },
        border: { DEFAULT: 'rgb(var(--line-rgb) / <alpha-value>)', hover: 'rgb(var(--line-hover-rgb) / <alpha-value>)' },
        accent: { DEFAULT: 'rgb(var(--action-rgb) / <alpha-value>)', hover: 'rgb(var(--action-hover-rgb) / <alpha-value>)' },
        success: 'rgb(var(--success-rgb) / <alpha-value>)', warning: 'rgb(var(--warning-rgb) / <alpha-value>)', danger: 'rgb(var(--danger-rgb) / <alpha-value>)',
        text: { primary: 'rgb(var(--ink-rgb) / <alpha-value>)', secondary: 'rgb(var(--secondary-rgb) / <alpha-value>)', muted: 'rgb(var(--muted-rgb) / <alpha-value>)' }
      },
      fontFamily: {
        sans: ['Segoe UI Variable', 'Segoe UI', 'Microsoft YaHei UI', 'PingFang SC', 'Noto Sans CJK SC', 'Noto Sans SC', 'WenQuanYi Micro Hei', 'system-ui', 'sans-serif'],
        mono: ['Cascadia Code', 'Consolas', 'JetBrains Mono', 'DejaVu Sans Mono', 'Noto Sans Mono', 'monospace']
      }
    }
  },
  plugins: []
}
