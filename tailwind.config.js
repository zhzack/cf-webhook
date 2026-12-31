import { b1uegreyPreset, getUiContentPath } from '@b1uegrey/ui/tailwind-preset';

/** @type {import('tailwindcss').Config} */
export default {
  presets: [b1uegreyPreset],
  content: [
    './index.html',
    './src/**/*.{js,ts,jsx,tsx}',
    getUiContentPath(),
  ],
  theme: {
    extend: {
      colors: {
        // 将存量蓝灰 slate 统一映射为 Vercel / Linear 风格中性 Zinc/Obsidian 色阶
        slate: {
          50: '#fafafa',
          100: '#f4f4f5',
          200: '#e4e4e7',
          300: '#d4d4d8',
          400: '#a1a1aa',
          500: '#71717a',
          600: '#52525b',
          700: '#3f3f46',
          800: '#27272a',
          900: '#111113',
          950: '#09090b',
        },
      },
    },
  },
};
