/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  darkMode: ['selector', ':is([data-theme="dark"], [data-theme="cyber"])'],
  theme: {
    extend: {
      colors: {
        primary: { DEFAULT: '#4338ca', foreground: '#ffffff' },
        confirm: '#066847',
        memory: '#ad410a',
        destructive: '#b91c1c',
        muted: 'rgb(var(--album-muted) / <alpha-value>)'
      }
    }
  },
  plugins: []
}
