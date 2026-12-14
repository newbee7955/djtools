import { WebContentsView, BrowserWindow, app } from 'electron'
import { join } from 'path'
import { existsSync } from 'fs'
import type { PluginIntent } from '@doujiao/plugin-sdk'
import { setupSecurityGuards } from '../security'
import { PluginIntentQueue, type IntentTarget } from './plugin-intent'

export interface PluginViewInstance {
  pluginId: string
  view: WebContentsView
  isAttached: boolean
  isLoaded?: boolean
}

const LIGHT_THEME_CSS = `
  /* 基础文档与根容器 */
  html, body, #root, .min-h-screen, .min-h-full, .h-screen {
    background-color: #f8fafc !important;
    color: #0f172a !important;
    color-scheme: light !important;
  }

  /* 页面底色类 */
  .bg-slate-950,
  .bg-\\[\\#0b0f19\\],
  .bg-\\[\\#0f172a\\],
  .bg-\\[\\#030712\\],
  .bg-\\[\\#0a0f1d\\],
  .bg-background {
    background-color: #f8fafc !important;
  }

  /* 面板、卡片与内容容器：全面支持 98/95/90/80/70/60/50/40/30/20 等各类半透明度 */
  .bg-slate-900,
  .bg-card,
  .bg-slate-950\\/95,
  .bg-slate-950\\/90,
  .bg-slate-950\\/85,
  .bg-slate-950\\/80,
  .bg-slate-950\\/70,
  .bg-slate-950\\/60,
  .bg-slate-950\\/50,
  .bg-slate-950\\/40,
  .bg-slate-950\\/30,
  .bg-slate-950\\/20,
  .bg-slate-900\\/98,
  .bg-slate-900\\/95,
  .bg-slate-900\\/90,
  .bg-slate-900\\/85,
  .bg-slate-900\\/80,
  .bg-slate-900\\/70,
  .bg-slate-900\\/60,
  .bg-slate-900\\/50,
  .bg-slate-900\\/40,
  .bg-slate-900\\/30,
  .bg-slate-900\\/20 {
    background-color: #ffffff !important;
    box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05) !important;
  }

  /* 次级内容/预览块/输入框容器：弱灰底色 */
  .bg-slate-800,
  .bg-slate-800\\/95,
  .bg-slate-800\\/90,
  .bg-slate-800\\/80,
  .bg-slate-800\\/70,
  .bg-slate-800\\/60,
  .bg-slate-800\\/50,
  .bg-slate-800\\/40,
  .bg-slate-800\\/30,
  .bg-slate-800\\/20,
  .bg-muted {
    background-color: #f1f5f9 !important;
  }

  /* 边框线条：覆盖各类透明度 */
  .border-slate-800,
  .border-slate-700,
  .border-slate-600,
  .border-slate-800\\/90,
  .border-slate-800\\/80,
  .border-slate-800\\/70,
  .border-slate-800\\/60,
  .border-slate-800\\/50,
  .border-slate-800\\/40,
  .border-slate-700\\/90,
  .border-slate-700\\/80,
  .border-slate-700\\/70,
  .border-slate-700\\/60,
  .border-slate-700\\/50,
  .border-slate-700\\/40,
  .border-slate-600\\/50,
  .border-border {
    border-color: #e2e8f0 !important;
  }

  /* 浮层半透明遮罩层保持半透明暗色，不被覆盖为纯白 */
  .fixed.inset-0:not([class*="bg-white"]):not([class*="bg-slate-50"]) {
    background-color: rgba(15, 23, 42, 0.55) !important;
  }

  /* 亮色底板上的文字层级：统一转为高对比深色，避免浅色次级按钮白底白字 */
  .text-foreground {
    color: #0f172a !important;
  }

  .text-white:not(button):not(button *):not(.album-media):not(.album-media *):not(.bg-sky-600):not(.bg-emerald-600):not(.bg-indigo-600):not(.bg-rose-600):not(.bg-blue-600):not(.bg-amber-600):not(.bg-amber-500):not(.bg-red-600),
  .text-slate-100:not(.album-media *),
  .text-slate-200:not(.album-media *),
  .text-gray-100,
  .text-gray-200 {
    color: #0f172a !important;
  }

  button:is(.bg-slate-800, .bg-slate-900, .bg-slate-950, .bg-slate-800\\/95, .bg-slate-800\\/80, .bg-slate-800\\/70, .bg-slate-800\\/60, .bg-slate-800\\/50, .bg-slate-800\\/40, .bg-slate-900\\/95, .bg-slate-900\\/90, .bg-slate-900\\/80, .bg-slate-900\\/60, .bg-slate-900\\/50, .bg-slate-900\\/40).text-white,
  button:is(.bg-slate-800, .bg-slate-900, .bg-slate-950, .bg-slate-800\\/95, .bg-slate-800\\/80, .bg-slate-800\\/70, .bg-slate-800\\/60, .bg-slate-800\\/50, .bg-slate-800\\/40, .bg-slate-900\\/95, .bg-slate-900\\/90, .bg-slate-900\\/80, .bg-slate-900\\/60, .bg-slate-900\\/50, .bg-slate-900\\/40).text-white * {
    color: #0f172a !important;
  }

  .text-slate-300:not(.album-media *),
  .text-gray-300 {
    color: #334155 !important;
  }

  .text-slate-400:not(.album-media *),
  .text-gray-400,
  .text-muted-foreground {
    color: #475569 !important;
  }

  .text-slate-500,
  .text-gray-500 {
    color: #64748b !important;
  }

  /* 浅底上的彩色强调文字与图标：统一加深保证对比度 */
  .text-indigo-400,
  .text-indigo-300,
  .text-indigo-200,
  .text-indigo-200\\/90,
  .text-indigo-300\\/90 {
    color: #4338ca !important;
  }

  .text-emerald-400,
  .text-emerald-300,
  .text-emerald-200,
  .text-emerald-300\\/80,
  .text-emerald-400\\/90 {
    color: #047857 !important;
  }

  .text-amber-500,
  .text-amber-400,
  .text-amber-300,
  .text-amber-200,
  .text-amber-300\\/90,
  .text-amber-100\\/90,
  .text-amber-100\\/70 {
    color: #b45309 !important;
  }

  .text-rose-400,
  .text-rose-300,
  .text-rose-200,
  .text-red-400,
  .text-red-300 {
    color: #be123c !important;
  }

  .text-sky-500,
  .text-sky-400,
  .text-sky-300 {
    color: #0369a1 !important;
  }

  .text-cyan-400,
  .text-cyan-300 {
    color: #0e7490 !important;
  }

  .text-teal-400,
  .text-teal-300 {
    color: #0f766e !important;
  }

  .text-blue-400 {
    color: #1d4ed8 !important;
  }

  .text-pink-400,
  .text-pink-400\\/90 {
    color: #be185d !important;
  }

  /* 深色半透明彩色底板（900/950/*）转为柔和浅底 + 深色文字 */
  .bg-rose-950\\/20,
  .bg-rose-950\\/40,
  .bg-rose-950\\/60,
  .bg-rose-950\\/80,
  .bg-rose-950\\/90,
  .bg-rose-900\\/60 {
    background-color: #fff1f2 !important;
    border-color: #fecdd3 !important;
    color: #be123c !important;
  }
  .hover\\:bg-rose-900:hover,
  .hover\\:bg-rose-900\\/60:hover,
  .hover\\:bg-rose-900\\/30:hover,
  .hover\\:bg-rose-800:hover,
  .hover\\:bg-rose-950\\/60:hover {
    background-color: #ffe4e6 !important;
    color: #9f1239 !important;
  }

  .bg-emerald-900\\/40,
  .bg-emerald-950\\/30,
  .bg-emerald-950\\/40,
  .bg-emerald-950\\/50,
  .bg-emerald-950\\/60,
  .bg-emerald-950\\/80,
  .bg-emerald-950\\/90 {
    background-color: #ecfdf5 !important;
    border-color: #a7f3d0 !important;
    color: #047857 !important;
  }
  .hover\\:bg-emerald-800\\/60:hover {
    background-color: #d1fae5 !important;
    color: #065f46 !important;
  }

  .bg-sky-950\\/30,
  .bg-sky-950\\/60,
  .bg-sky-950\\/80,
  .bg-sky-950\\/95 {
    background-color: #f0f9ff !important;
    border-color: #bae6fd !important;
    color: #0369a1 !important;
  }
  .hover\\:bg-sky-900:hover {
    background-color: #e0f2fe !important;
  }

  .bg-indigo-950\\/20,
  .bg-indigo-950\\/40,
  .bg-indigo-950\\/60 {
    background-color: #eef2ff !important;
    border-color: #c7d2fe !important;
    color: #4338ca !important;
  }

  .bg-amber-950\\/50,
  .bg-amber-950\\/60 {
    background-color: #fffbeb !important;
    border-color: #fde68a !important;
    color: #b45309 !important;
  }

  .bg-teal-950\\/60 {
    background-color: #f0fdfa !important;
    border-color: #99f6e4 !important;
    color: #0f766e !important;
  }

  /* 弱色彩色半透明提示卡片与软底按钮：仅精确匹配，杜绝误伤 bg-*-500 / hover:bg-* */
  :is(.bg-indigo-500\\/10, .bg-indigo-500\\/15, .bg-indigo-500\\/20, .bg-indigo-500\\/30, .bg-indigo-600\\/15, .bg-indigo-600\\/20, .bg-indigo-600\\/30, .bg-indigo-50, .bg-indigo-100) {
    color: #4338ca !important;
  }
  :is(.bg-indigo-500\\/10, .bg-indigo-500\\/15, .bg-indigo-500\\/20, .bg-indigo-500\\/30, .bg-indigo-600\\/15, .bg-indigo-600\\/20, .bg-indigo-600\\/30, .bg-indigo-50, .bg-indigo-100) :is(span, p, strong):not(button *) {
    color: #4338ca !important;
  }

  :is(.bg-emerald-500\\/10, .bg-emerald-500\\/15, .bg-emerald-500\\/20, .bg-emerald-600\\/20, .bg-emerald-50, .bg-emerald-100) {
    color: #047857 !important;
  }
  :is(.bg-emerald-500\\/10, .bg-emerald-500\\/15, .bg-emerald-500\\/20, .bg-emerald-600\\/20, .bg-emerald-50, .bg-emerald-100) :is(span, p, strong):not(button *) {
    color: #047857 !important;
  }

  :is(.bg-amber-500\\/10, .bg-amber-500\\/15, .bg-amber-500\\/20, .bg-amber-500\\/30, .bg-amber-50, .bg-amber-100) {
    color: #b45309 !important;
  }
  :is(.bg-amber-500\\/10, .bg-amber-500\\/15, .bg-amber-500\\/20, .bg-amber-500\\/30, .bg-amber-50, .bg-amber-100) :is(span, p, strong):not(button *) {
    color: #b45309 !important;
  }

  :is(.bg-rose-500\\/10, .bg-rose-500\\/15, .bg-rose-500\\/20, .bg-rose-50, .bg-rose-100) {
    color: #be123c !important;
  }
  :is(.bg-rose-500\\/10, .bg-rose-500\\/15, .bg-rose-500\\/20, .bg-rose-50, .bg-rose-100) :is(span, p, strong):not(button *) {
    color: #be123c !important;
  }

  :is(.bg-sky-500\\/10, .bg-sky-500\\/20, .bg-sky-500\\/30, .bg-sky-600\\/20, .bg-sky-50, .bg-sky-100) {
    color: #0369a1 !important;
  }
  :is(.bg-sky-500\\/10, .bg-sky-500\\/20, .bg-sky-500\\/30, .bg-sky-600\\/20, .bg-sky-50, .bg-sky-100) :is(span, p, strong):not(button *) {
    color: #0369a1 !important;
  }

  :is(.bg-blue-500\\/10, .bg-blue-50, .bg-blue-100) {
    color: #1d4ed8 !important;
  }
  :is(.bg-blue-500\\/10, .bg-blue-50, .bg-blue-100) :is(span, p, strong):not(button *) {
    color: #1d4ed8 !important;
  }

  .bg-teal-500\\/10 {
    color: #0f766e !important;
  }
  .bg-pink-500\\/10 {
    color: #be185d !important;
  }

  /* 亮色模式下实心彩色按钮加深，保证白字高对比度 */
  :is(button, a):is(.bg-amber-600, .bg-amber-700) {
    background: linear-gradient(135deg, #d97706 0%, #c2410c 100%) !important;
    border-color: rgba(194, 65, 12, 0.45) !important;
  }
  :is(button, a):is(.bg-amber-600, .bg-amber-700):hover:not(:disabled) {
    background: linear-gradient(135deg, #b45309 0%, #9a3412 100%) !important;
  }

  :is(button, a):is(.bg-emerald-600, .bg-emerald-600\\/80) {
    background-color: #059669 !important;
  }
  :is(button, a):is(.bg-emerald-600, .bg-emerald-600\\/80, .bg-emerald-500, .bg-emerald-500\\/80):hover:not(:disabled) {
    background-color: #047857 !important;
  }

  :is(button, a):is(.bg-sky-600, .bg-sky-600\\/80) {
    background-color: #0284c7 !important;
  }
  :is(button, a):is(.bg-sky-600, .bg-sky-600\\/80, .bg-sky-500, .bg-sky-500\\/80):hover:not(:disabled) {
    background-color: #0369a1 !important;
  }

  :is(button, a):is(.bg-indigo-600, .bg-indigo-600\\/80):hover:not(:disabled) {
    background-color: #4338ca !important;
  }

  :is(button, a):is(.bg-rose-600):hover:not(:disabled) {
    background-color: #be123c !important;
  }

  :is(button, a):is(
    .bg-indigo-500, .bg-indigo-600, .bg-indigo-700, .bg-indigo-600\\/80,
    .bg-emerald-500, .bg-emerald-600, .bg-emerald-700, .bg-emerald-500\\/80, .bg-emerald-600\\/80,
    .bg-rose-500, .bg-rose-600, .bg-rose-700,
    .bg-red-500, .bg-red-600, .bg-red-700,
    .bg-amber-600, .bg-amber-700,
    .bg-blue-500, .bg-blue-600, .bg-blue-700,
    .bg-sky-500, .bg-sky-600, .bg-sky-700, .bg-sky-500\\/80, .bg-sky-600\\/80
  ):disabled,
  :is(button, a):is(.bg-gradient-to-r, .bg-gradient-to-br, .bg-gradient-to-tr, .bg-gradient-to-b, .bg-gradient-to-t):disabled {
    opacity: 0.72 !important;
  }

  /* 实心彩色按钮及其子元素保持纯白高对比（精确类名，保留 text-slate-950/900 深字亮底渐变按钮） */
  :is(button, a):is(
    .bg-indigo-500, .bg-indigo-600, .bg-indigo-700, .bg-indigo-600\\/80,
    .bg-emerald-500, .bg-emerald-600, .bg-emerald-700, .bg-emerald-500\\/80, .bg-emerald-600\\/80,
    .bg-rose-500, .bg-rose-600, .bg-rose-700,
    .bg-red-500, .bg-red-600, .bg-red-700,
    .bg-amber-600, .bg-amber-700,
    .bg-blue-500, .bg-blue-600, .bg-blue-700,
    .bg-sky-500, .bg-sky-600, .bg-sky-700, .bg-sky-500\\/80, .bg-sky-600\\/80,
    .bg-primary, .bg-confirm, .bg-memory, .bg-destructive
  ),
  :is(button, a):is(
    .bg-indigo-500, .bg-indigo-600, .bg-indigo-700, .bg-indigo-600\\/80,
    .bg-emerald-500, .bg-emerald-600, .bg-emerald-700, .bg-emerald-500\\/80, .bg-emerald-600\\/80,
    .bg-rose-500, .bg-rose-600, .bg-rose-700,
    .bg-red-500, .bg-red-600, .bg-red-700,
    .bg-amber-600, .bg-amber-700,
    .bg-blue-500, .bg-blue-600, .bg-blue-700,
    .bg-sky-500, .bg-sky-600, .bg-sky-700, .bg-sky-500\\/80, .bg-sky-600\\/80,
    .bg-primary, .bg-confirm, .bg-memory, .bg-destructive
  ) *,
  :is(button, a):is(.bg-gradient-to-r, .bg-gradient-to-br, .bg-gradient-to-tr, .bg-gradient-to-b, .bg-gradient-to-t):not(.text-slate-950):not(.text-slate-900),
  :is(button, a):is(.bg-gradient-to-r, .bg-gradient-to-br, .bg-gradient-to-tr, .bg-gradient-to-b, .bg-gradient-to-t):not(.text-slate-950):not(.text-slate-900) *,
  div:is(.bg-sky-600, .bg-emerald-600, .bg-indigo-600, .bg-rose-600, .bg-blue-600).text-white,
  div:is(.bg-sky-600, .bg-emerald-600, .bg-indigo-600, .bg-rose-600, .bg-blue-600).text-white * {
    color: #ffffff !important;
  }

  /* 表单输入与文本框 */
  input:not([type="checkbox"]):not([type="radio"]):not([type="color"]),
  textarea,
  select {
    background-color: #ffffff !important;
    color: #0f172a !important;
    border-color: #cbd5e1 !important;
  }

  input::placeholder,
  textarea::placeholder {
    color: #94a3b8 !important;
  }

  /* 悬浮交互状态 */
  .hover\\:bg-slate-800:hover,
  .hover\\:bg-slate-800\\/40:hover,
  .hover\\:bg-slate-800\\/50:hover,
  .hover\\:bg-slate-800\\/60:hover,
  .hover\\:bg-slate-800\\/80:hover,
  .hover\\:bg-slate-800\\/95:hover,
  .hover\\:bg-slate-700:hover,
  .hover\\:bg-slate-700\\/60:hover,
  .hover\\:bg-slate-900:hover,
  .hover\\:bg-slate-900\\/50:hover,
  .hover\\:bg-slate-900\\/60:hover {
    background-color: #e2e8f0 !important;
  }

  .hover\\:text-white:hover:not(.hover\\:bg-emerald-600):not(.hover\\:bg-emerald-500):not(.hover\\:bg-indigo-600):not(.hover\\:bg-indigo-500):not(.hover\\:bg-rose-600):not(.hover\\:bg-rose-500):not(.hover\\:bg-sky-600):not(.hover\\:bg-sky-500):not(.hover\\:bg-sky-700):not(.hover\\:bg-blue-500):not(.hover\\:bg-red-600):not(.hover\\:bg-red-800):not(.hover\\:bg-amber-600):not(.album-media *),
  .hover\\:text-slate-100:hover:not(.album-media *),
  .hover\\:text-slate-200:hover:not(.album-media *),
  .hover\\:text-slate-300:hover:not(.album-media *) {
    color: #0f172a !important;
  }

  .hover\\:text-sky-300:hover,
  .hover\\:text-sky-400:hover {
    color: #0369a1 !important;
  }
  .hover\\:text-emerald-300:hover,
  .hover\\:text-emerald-400:hover {
    color: #047857 !important;
  }
  .hover\\:text-indigo-200:hover,
  .hover\\:text-indigo-300:hover,
  .hover\\:text-indigo-400:hover {
    color: #4338ca !important;
  }
  .hover\\:text-amber-300:hover,
  .hover\\:text-amber-400:hover {
    color: #b45309 !important;
  }
  .hover\\:text-rose-300:hover,
  .hover\\:text-rose-400:hover,
  .hover\\:text-red-300:hover,
  .hover\\:text-red-400:hover {
    color: #be123c !important;
  }
  .hover\\:text-blue-400:hover {
    color: #1d4ed8 !important;
  }

  :is(button, a).hover\\:bg-emerald-600:hover:not(:disabled) {
    background-color: #059669 !important;
  }
  :is(button, a).hover\\:bg-emerald-500:hover:not(:disabled) {
    background-color: #047857 !important;
  }
  :is(button, a).hover\\:bg-indigo-600:hover:not(:disabled) {
    background-color: #4f46e5 !important;
  }
  :is(button, a).hover\\:bg-indigo-500:hover:not(:disabled) {
    background-color: #4338ca !important;
  }
  :is(button, a).hover\\:bg-rose-600:hover:not(:disabled),
  :is(button, a).hover\\:bg-red-600:hover:not(:disabled) {
    background-color: #e11d48 !important;
  }
  :is(button, a).hover\\:bg-rose-500:hover:not(:disabled) {
    background-color: #be123c !important;
  }
  :is(button, a).hover\\:bg-red-800:hover:not(:disabled) {
    background-color: #991b1b !important;
  }
  :is(button, a).hover\\:bg-sky-600:hover:not(:disabled) {
    background-color: #0284c7 !important;
  }
  :is(button, a).hover\\:bg-sky-500:hover:not(:disabled),
  :is(button, a).hover\\:bg-sky-700:hover:not(:disabled) {
    background-color: #0369a1 !important;
  }
  :is(button, a).hover\\:bg-blue-500:hover:not(:disabled) {
    background-color: #2563eb !important;
  }
  :is(button, a).hover\\:bg-amber-600:hover:not(:disabled) {
    background-color: #d97706 !important;
  }

  :is(button, a):is(
    .hover\\:bg-emerald-600, .hover\\:bg-emerald-500,
    .hover\\:bg-indigo-600, .hover\\:bg-indigo-500,
    .hover\\:bg-rose-600, .hover\\:bg-rose-500,
    .hover\\:bg-sky-600, .hover\\:bg-sky-500, .hover\\:bg-sky-700,
    .hover\\:bg-blue-500, .hover\\:bg-red-600, .hover\\:bg-red-800,
    .hover\\:bg-amber-600
  ):hover:not(:disabled),
  :is(button, a):is(
    .hover\\:bg-emerald-600, .hover\\:bg-emerald-500,
    .hover\\:bg-indigo-600, .hover\\:bg-indigo-500,
    .hover\\:bg-rose-600, .hover\\:bg-rose-500,
    .hover\\:bg-sky-600, .hover\\:bg-sky-500, .hover\\:bg-sky-700,
    .hover\\:bg-blue-500, .hover\\:bg-red-600, .hover\\:bg-red-800,
    .hover\\:bg-amber-600
  ):hover:not(:disabled) * {
    color: #ffffff !important;
  }

  .hover\\:border-slate-700:hover,
  .hover\\:border-slate-800:hover {
    border-color: #cbd5e1 !important;
  }

  /* 滚动条 */
  ::-webkit-scrollbar {
    width: 6px !important;
    height: 6px !important;
  }
  ::-webkit-scrollbar-track {
    background: transparent !important;
  }
  ::-webkit-scrollbar-thumb {
    background: #cbd5e1 !important;
    border-radius: 9999px !important;
  }
  ::-webkit-scrollbar-thumb:hover {
    background: #94a3b8 !important;
  }
`

const CYBER_THEME_CSS = `
  html, body, #root, .min-h-screen, .min-h-full, .h-screen {
    background-color: #030712 !important;
    color: #f0f9ff !important;
    color-scheme: dark !important;
  }

  .bg-slate-950,
  .bg-\\[\\#0b0f19\\],
  .bg-\\[\\#0f172a\\],
  .bg-\\[\\#0a0f1d\\] {
    background-color: #030712 !important;
  }

  .bg-slate-900 {
    background-color: #0a1526 !important;
  }

  .bg-slate-800 {
    background-color: #0f223d !important;
  }

  .bg-slate-950\\/80,
  .bg-slate-950\\/60,
  .bg-slate-950\\/40 {
    background-color: #081324 !important;
  }

  .bg-slate-900\\/90,
  .bg-slate-900\\/80,
  .bg-slate-900\\/60,
  .bg-slate-900\\/40 {
    background-color: #0d1b30 !important;
  }

  .border-slate-800,
  .border-slate-700,
  .border-slate-800\\/80,
  .border-slate-800\\/60,
  .border-slate-800\\/40,
  .border-slate-700\\/50 {
    border-color: #1a365d !important;
  }

  .text-white,
  .text-slate-100 {
    color: #f0f9ff !important;
  }

  .text-slate-200,
  .text-slate-300 {
    color: #bae6fd !important;
  }

  .text-slate-400 {
    color: #7dd3fc !important;
  }

  .text-slate-500 {
    color: #38bdf8 !important;
  }

  input:not([type="checkbox"]):not([type="radio"]):not([type="color"]),
  textarea,
  select {
    background-color: #050d19 !important;
    color: #f0f9ff !important;
    border-color: #1a365d !important;
  }

  input::placeholder,
  textarea::placeholder {
    color: #0369a1 !important;
  }

  .hover\\:bg-slate-800:hover,
  .hover\\:bg-slate-700:hover,
  .hover\\:bg-slate-900:hover {
    background-color: #132a4e !important;
  }

  ::-webkit-scrollbar {
    width: 6px !important;
    height: 6px !important;
  }
  ::-webkit-scrollbar-track {
    background: transparent !important;
  }
  ::-webkit-scrollbar-thumb {
    background: #1e3f73 !important;
    border-radius: 9999px !important;
  }
  ::-webkit-scrollbar-thumb:hover {
    background: #2b6cb0 !important;
  }
`

export class PluginViewContainerManager {
  private static instance: PluginViewContainerManager
  private views: Map<string, PluginViewInstance> = new Map()
  private mainWindow: BrowserWindow | null = null
  private activePluginId: string | null = null
  private currentBounds: Electron.Rectangle = { x: 220, y: 50, width: 980, height: 750 }
  private currentTheme: string = 'dark'
  private readonly intentQueue = new PluginIntentQueue()

  private constructor() {}

  public static getInstance(): PluginViewContainerManager {
    if (!PluginViewContainerManager.instance) {
      PluginViewContainerManager.instance = new PluginViewContainerManager()
    }
    return PluginViewContainerManager.instance
  }

  public init(mainWindow: BrowserWindow): void {
    this.mainWindow = mainWindow

    const onBoundsChange = () => {
      this.updateViewBounds()
      // Windows 上窗口最大化/还原时偶发异步尺寸延迟，追加一次延迟刷新确保贴合
      setTimeout(() => this.updateViewBounds(), 50)
    }

    // 监听主窗口各类缩放、最大化、还原与全屏事件，确保视口始终精确贴合
    mainWindow.on('resize', onBoundsChange)
    mainWindow.on('resized', onBoundsChange)
    mainWindow.on('maximize', onBoundsChange)
    mainWindow.on('unmaximize', onBoundsChange)
    mainWindow.on('restore', onBoundsChange)
    mainWindow.on('enter-full-screen', onBoundsChange)
    mainWindow.on('leave-full-screen', onBoundsChange)
  }

  public setTheme(theme: string): void {
    this.currentTheme = theme
    for (const instance of this.views.values()) {
      this.applyThemeToView(instance.view, theme)
    }
  }

  private getThemeScript(theme: string): string {
    const css = theme === 'light' ? LIGHT_THEME_CSS : theme === 'cyber' ? CYBER_THEME_CSS : ''
    const escapedCss = JSON.stringify(css)
    const escapedTheme = JSON.stringify(theme)
    return `
      (function() {
        try {
          const THEME_STYLE_ID = 'doujiao-injected-theme-style';
          document.documentElement.setAttribute('data-theme', ${escapedTheme});
          document.body.setAttribute('data-theme', ${escapedTheme});

          let styleEl = document.getElementById(THEME_STYLE_ID);
          if (${escapedTheme} === 'dark') {
            if (styleEl) styleEl.remove();
            return;
          }

          if (!styleEl) {
            styleEl = document.createElement('style');
            styleEl.id = THEME_STYLE_ID;
            document.head.appendChild(styleEl);
          }
          styleEl.textContent = ${escapedCss};
        } catch (e) {
          console.error('[Theme] 注入插件主题失败:', e);
        }
      })();
    `
  }

  private applyThemeToView(view: WebContentsView, theme: string): void {
    if (view.webContents.isDestroyed()) return
    const script = this.getThemeScript(theme)
    if (view.webContents.isLoading()) {
      view.webContents.once('did-finish-load', () => {
        if (!view.webContents.isDestroyed()) {
          view.webContents.executeJavaScript(script).catch(() => {})
        }
      })
    } else {
      view.webContents.executeJavaScript(script).catch(() => {})
    }
  }

  public setBounds(bounds: Electron.Rectangle): void {
    this.currentBounds = bounds
    this.updateViewBounds()
  }

  private sidebarWidth: number = 240
  private rightDrawerWidth: number = 0
  private leftOverlayWidth: number = 0

  public setSidebarWidth(width: number): void {
    if (typeof width === 'number' && width > 0) {
      this.sidebarWidth = width
      this.updateViewBounds()
    }
  }

  public setRightDrawerWidth(width: number): void {
    if (typeof width === 'number' && width >= 0) {
      this.rightDrawerWidth = width
      this.updateViewBounds()
    }
  }

  public setLeftOverlayWidth(_width: number): void {
    // 更多插件现已升级为完全悬浮在插件上方的浮动窗口，不再挤压或挪动主插件视口
    this.leftOverlayWidth = 0
  }

  private updateViewBounds(): void {
    if (!this.mainWindow || !this.activePluginId) return
    const instance = this.views.get(this.activePluginId)
    if (instance && instance.isAttached) {
      const windowBounds = this.mainWindow.getContentBounds()
      const effectiveLeft = this.sidebarWidth
      // 侧边栏宽度动态适配 (展开 240px，折叠 68px)，右侧抽屉动态适配 (打开 384px，关闭 0px)，顶部标题栏 50px
      const targetBounds = {
        x: effectiveLeft,
        y: 50,
        width: Math.max(100, windowBounds.width - effectiveLeft - this.rightDrawerWidth),
        height: Math.max(300, windowBounds.height - 50)
      }
      instance.view.setBounds(targetBounds)
    }
  }

  public getPluginIdByWebContentsId(webContentsId: number): string | null {
    for (const [pluginId, instance] of this.views.entries()) {
      if (instance.view.webContents.id === webContentsId) {
        return pluginId
      }
    }
    return null
  }

  private toIntentTarget(instance: PluginViewInstance): IntentTarget {
    return {
      isLoaded: () => Boolean(instance.isLoaded) && !instance.view.webContents.isDestroyed(),
      isDestroyed: () => instance.view.webContents.isDestroyed(),
      sendIntent: (intent: PluginIntent) => {
        instance.view.webContents.send('plugin:lifecycle:intent', intent)
      }
    }
  }

  /**
   * 挂载或切换到指定插件的沙箱视图
   */
  public async showPlugin(pluginId: string, intent?: PluginIntent): Promise<void> {
    if (!this.mainWindow) return

    // 1. 如果已有其他插件正在显示，先移除其 View
    if (this.activePluginId && this.activePluginId !== pluginId) {
      const current = this.views.get(this.activePluginId)
      if (current && current.isAttached) {
        this.mainWindow.contentView.removeChildView(current.view)
        current.isAttached = false
      }
    }

    // 2. 检查或新建目标插件的 View
    let instance = this.views.get(pluginId)
    const reopening = instance && !instance.isAttached
    if (!instance) {
      instance = this.createPluginView(pluginId)
      this.views.set(pluginId, instance)
    }

    // 3. 挂载到主窗口
    if (!instance.isAttached) {
      this.mainWindow.contentView.addChildView(instance.view)
      instance.isAttached = true
      if (reopening && !instance.view.webContents.isDestroyed()) {
        instance.view.webContents.send('plugin:lifecycle:shown')
      }
    }

    this.activePluginId = pluginId
    this.updateViewBounds()
    this.applyThemeToView(instance.view, this.currentTheme)

    if (intent) {
      this.intentQueue.dispatch(pluginId, intent, this.toIntentTarget(instance))
    }
  }

  public getActivePluginId(): string | null {
    return this.activePluginId
  }

  public getActivePluginView(): PluginViewInstance | undefined {
    if (!this.activePluginId) return undefined
    return this.views.get(this.activePluginId)
  }

  /**
   * 隐藏当前插件沙箱（例如切回“插件市场”或“设置”页时）
   */
  public hideCurrentPlugin(): void {
    if (!this.mainWindow || !this.activePluginId) return
    const instance = this.views.get(this.activePluginId)
    if (instance && instance.isAttached) {
      this.mainWindow.contentView.removeChildView(instance.view)
      instance.isAttached = false
    }
    this.activePluginId = null
  }

  /**
   * 销毁指定插件沙箱视图
   */
  public destroyPluginView(pluginId: string): void {
    this.intentQueue.clear(pluginId)
    const instance = this.views.get(pluginId)
    if (instance) {
      if (instance.isAttached && this.mainWindow) {
        this.mainWindow.contentView.removeChildView(instance.view)
      }
      instance.view.webContents.close()
      this.views.delete(pluginId)
      if (this.activePluginId === pluginId) {
        this.activePluginId = null
      }
    }
  }

  /**
   * 销毁所有插件沙箱视图（主窗口退出或关闭时彻底释放资源，防止孤儿进程残留）
   */
  public destroyAll(): void {
    this.intentQueue.clear()
    for (const [pluginId, instance] of this.views.entries()) {
      try {
        if (instance.isAttached && this.mainWindow) {
          this.mainWindow.contentView.removeChildView(instance.view)
        }
        if (!instance.view.webContents.isDestroyed()) {
          instance.view.webContents.close()
        }
      } catch (err) {
        console.warn(`[PluginView] 销毁插件视图 ${pluginId} 异常:`, err)
      }
    }
    this.views.clear()
    this.activePluginId = null
  }

  /**
   * 向所有运行中的插件沙箱实例广播 IPC 消息（不论是否正在前台显示）
   */
  public broadcastToPlugins(channel: string, ...args: any[]): void {
    for (const instance of this.views.values()) {
      if (!instance.view.webContents.isDestroyed()) {
        instance.view.webContents.send(channel, ...args)
      }
    }
  }

  /** 向指定插件发送 IPC 消息，包括后台缓存的视图。 */
  public getPluginContents(pluginId:string): Electron.WebContents | undefined {
    return this.views.get(pluginId)?.view.webContents
  }

  public sendToPlugin(pluginId: string, channel: string, ...args: any[]): void {
    const instance = this.views.get(pluginId)
    if (instance && !instance.view.webContents.isDestroyed()) {
      instance.view.webContents.send(channel, ...args)
    }
  }

  private createPluginView(pluginId: string): PluginViewInstance {
    const pluginPreloadPath = existsSync(join(__dirname, '../preload/plugin.cjs'))
      ? join(__dirname, '../preload/plugin.cjs')
      : join(app.getAppPath(), 'out/preload/plugin.cjs')

    const view = new WebContentsView({
      webPreferences: {
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
        preload: pluginPreloadPath,
        webSecurity: true,
        allowRunningInsecureContent: false,
        spellcheck: false,
        webviewTag: true
      }
    })

    // 挂载安全边界防护
    setupSecurityGuards(view.webContents, true)

    // 对内置 webview 挂载安全限制
    view.webContents.on('will-attach-webview', (_, webPreferences) => {
      delete (webPreferences as any).preload
      webPreferences.nodeIntegration = false
      webPreferences.contextIsolation = true
      webPreferences.sandbox = true
      webPreferences.allowRunningInsecureContent = false
    })

    const instance: PluginViewInstance = {
      pluginId,
      view,
      isAttached: false,
      isLoaded: false
    }

    view.webContents.on('did-start-loading', () => {
      instance.isLoaded = false
    })

    // 监听页面加载完成，自动注入当前宿主主题样式并投递挂起的 Intent
    view.webContents.on('did-finish-load', () => {
      instance.isLoaded = true
      this.applyThemeToView(view, this.currentTheme)
      this.intentQueue.flush(pluginId, this.toIntentTarget(instance))
    })

    // 加载自定义安全协议页面
    const pluginUrl = `doujiao-plugin://${pluginId}/index.html`
    view.webContents.loadURL(pluginUrl).catch((err) => {
      console.warn(`[PluginView] 加载插件页面失败 (${pluginUrl}):`, err.message)
    })

    return instance
  }
}
